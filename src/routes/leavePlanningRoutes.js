const express=require('express');
const rateLimit=require('express-rate-limit');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const logger=require('../utils/logger');
const EXPECTED_SENDER='13362186470';
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
function createLeavePlanningRouter({whatsappClient,env=process.env}){
 const router=express.Router();
 const dir=env.LEAVE_PLANNING_STORAGE_PATH||'/var/data/leave-planning';
 const groupFile=path.join(dir,'group.json');
 function auth(req,res,next){
  const expected=env.LEAVE_PLANNING_SECRET||'',actual=String(req.get('authorization')||'').replace(/^Bearer /,'');
  if(!expected||!actual||!crypto.timingSafeEqual(Buffer.from(hash(expected)),Buffer.from(hash(actual))))return res.status(401).json({error:'Unauthorized.'});
  next();
 }
 function identity(){const i=whatsappClient.getSenderIdentity();return {sender:i.phone||null,expectedSender:EXPECTED_SENDER,status:i.status,ready:i.status==='ready'&&i.phone===EXPECTED_SENDER};}
 function selected(){try{return JSON.parse(fs.readFileSync(groupFile,'utf8'));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
 function save(file,value,flags='w'){fs.mkdirSync(dir,{recursive:true,mode:0o700});const fd=fs.openSync(file,flags,0o600);try{fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
 const limit=rateLimit({windowMs:60*1000,limit:30,standardHeaders:true,legacyHeaders:false});
 router.use('/leave-planning',auth,limit);
 router.get('/leave-planning/status',async(_req,res)=>{
  const state=identity();res.set('Cache-Control','no-store');
  try{return res.json({...state,group:selected(),groups:state.ready?await whatsappClient.listGroups():[]});}
  catch{return res.status(503).json({...state,error:'WhatsApp groups could not be checked.'});}
 });

 router.post('/leave-planning/sales-tour-updates',async(req,res)=>{
  const start=Date.parse(req.body?.start), end=Date.parse(req.body?.end);
  if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start||end-start>25*60*60*1000)return res.status(422).json({error:'Choose one reporting day.'});
  if(!identity().ready)return res.status(409).json({error:'Reconnect Meridian business WhatsApp.'});
  try {
   const groups=(await whatsappClient.listGroups()).filter(g=>g.name.trim().toLowerCase()==='sales');
   if(groups.length!==1)return res.status(409).json({error:'Sales group unavailable.'});
   const rows=whatsappClient.listInboundMessages({since:new Date(start).toISOString(), groupId:groups[0].id, limit:10001});
   if(rows.length>10000)return res.status(503).json({error:'Sales message window exceeded.'});
   const updates=[];
   for(const row of rows){
    if(Date.parse(row.receivedAt)>=end)continue;
    const parts=String(row.body||'').split('|').map(x=>x.trim());
    if(parts.length<2||parts.length>4||!parts[1]||parts[1].length>150)continue;
    const type=parts[0].toLowerCase().replace(/[- ]+/g,' ');
    if(!['new tour','tour booked','tour done','walk in'].includes(type))continue;
    if(parts[2]&&!/^\d{4}-\d{2}-\d{2}$/.test(parts[2]))continue;
    if(parts[3]&&!/^([01]\d|2[0-3]):[0-5]\d$/.test(parts[3]))continue;
    updates.push({type,client:parts[1],date:parts[2]||'',time:parts[3]||'',receivedAt:row.receivedAt});
   }
   return res.set('Cache-Control','no-store').json({updates});
  }catch{return res.status(503).json({error:'Sales tour updates unavailable.'});}
 });

 router.post('/leave-planning/pairing',async(_req,res)=>{
  try{
   if(['starting','disconnected'].includes(whatsappClient.getStatus()))await whatsappClient.initializeWhatsApp();
   return res.set('Cache-Control','no-store').json({...identity(),qrDataUrl:whatsappClient.getQrDataUrl()||null});
  }catch{return res.status(503).json({error:'WhatsApp is reconnecting. Try again shortly.'});}
 });
 router.post('/leave-planning/group',async(req,res)=>{
  if(!identity().ready)return res.status(409).json({state:'NOT_ATTEMPTED',error:'Reconnect Meridian business WhatsApp.'});
  try{
   const group=(await whatsappClient.listGroups()).find(g=>g.id===req.body?.groupId);
   if(!group)return res.status(422).json({error:'Choose a current WhatsApp group.'});
   save(groupFile+'.tmp',group);fs.renameSync(groupFile+'.tmp',groupFile);
   return res.json({group});
  }catch{return res.status(503).json({error:'The group could not be saved.'});}
 });
 async function salesGroup(){
  const groups=(await whatsappClient.listGroups()).filter(g=>g.name.trim().toLowerCase()==='sales');
  if(groups.length!==1)throw new Error('Sales group unavailable');
  return groups[0].id;
 }
 async function respondToBrief(res, record, {salesReport, contact, cached}) {
  const body = {...record.body, ...(cached ? {cached:true} : {})};
  if (!salesReport || !body.messageId) return res.status(record.statusCode).json(body);
  const unconfirmed = {success:false, messageId:body.messageId, state:'DELIVERY_PENDING'};
  if (!identity().ready) return res.status(503).json(unconfirmed);
  try {
   if (contact !== await salesGroup() || !body.messageId.startsWith('true_'+contact+'_')) {
    return res.status(409).json({...unconfirmed,state:'SALES_GROUP_MISMATCH'});
   }
   const receipt = await whatsappClient.salesBriefReceipt(contact,body.messageId,{diagnostics:false});
   if (receipt.found && (receipt.readCount > 0 || receipt.deliveredCount > 0 || receipt.ack >= 2)) {
    return res.json({...body,delivery:'received'});
   }
   if (receipt.ack === -1) return res.status(502).json({...unconfirmed,state:'WHATSAPP_REJECTED'});
  } catch { /* Keep the saved ID so later checks never send a second copy. */ }
  return res.status(503).json(unconfirmed);
 }
 router.post('/leave-planning/sales-brief-receipt',async(req,res)=>{
  res.set('Cache-Control','no-store');
  const key=req.body?.reportKey;
  if(typeof key!=='string'||!/^brief:sales-(?:sample-|tours:|sales:)[A-Za-z0-9:.-]{1,120}$/.test(key))return res.status(422).json({error:'Invalid Sales report key.'});
  if(!identity().ready)return res.status(409).json({error:'Reconnect Meridian business WhatsApp.'});
  try{
   const record=JSON.parse(fs.readFileSync(path.join(dir,hash(key)+'.json'),'utf8'));
   const id=record.body?.messageId, group=await salesGroup();
   if(!id)return res.json({found:false,submission:record.body?.state||'unknown'});
   if(typeof id!=='string'||!id.startsWith('true_'+group+'_'))return res.status(409).json({error:'Receipt does not match the Sales group.'});
   return res.json(await whatsappClient.salesBriefReceipt(group,id));
  }catch(e){
   if(e.code==='ENOENT')return res.status(404).json({error:'No saved report receipt.'});
   return res.status(503).json({error:'WhatsApp receipt unavailable.'});
  }
 });
 router.post('/leave-planning/send-contact',async(req,res)=>{
  const key=String(req.get('x-idempotency-key')||''),{contact,message,imageBase64,imageFilename}=req.body||{};
  const asDocument=req.body?.imageAsDocument===true;
  const salesReport=/^brief:sales-(?:sample-|tours:|sales:)/.test(key);
  const blocked=error=>res.status(409).json({success:false,state:'NOT_ATTEMPTED',error});
  if(!/^brief:[a-zA-Z0-9_:.-]{1,180}$/.test(key)||typeof contact!=='string'||!contact.trim()||typeof message!=='string'||!message.trim()||message.length>10000)return blocked('Invalid internal brief notification.');
  if(imageBase64!=null&&typeof imageBase64!=='string')return blocked('Invalid brief image.');
  if(asDocument&&(!key.startsWith('brief:sales-')||!imageBase64))return blocked('Invalid Sales report attachment.');
  const file=path.join(dir,hash(key)+'.json'),fingerprint=hash(JSON.stringify({contact,message,imageBase64:imageBase64||'',imageFilename:imageFilename||'',...(asDocument?{imageAsDocument:true}:{})}));
  const unknown={statusCode:502,body:{success:false,state:'SEND_ATTEMPTED_UNCONFIRMED'}};
  try{const old=JSON.parse(fs.readFileSync(file,'utf8'));if(old.fingerprint!==fingerprint)return blocked('Notification key conflict.');return respondToBrief(res,old,{salesReport,contact,cached:true});}
  catch(e){if(e.code!=='ENOENT')return res.status(502).json(unknown.body);}
  if(!identity().ready)return blocked('Reconnect Meridian business WhatsApp.');
  if(asDocument||salesReport){
   try{
    if(contact!==(await salesGroup()))return blocked('Sales group mismatch.');
    if(salesReport){
     const posting=await whatsappClient.salesPostingStatus(contact);
     if(posting?.senderMember!==true)return blocked('Meridian 6470 membership in Sales could not be verified.');
     if(posting.adminsOnly && !posting.senderAdmin)return blocked('Only Sales group admins may post.');
    }
   }
   catch{return blocked('Sales group unavailable.');}
  }
  try{
   save(file,{fingerprint,...unknown},'wx');
   const fd=fs.openSync(dir,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  }catch(e){if(e.code==='EEXIST')return res.status(502).json(unknown.body);return blocked('Brief notification storage is unavailable.');}
  let outcome=unknown;
  const sendTarget=contact.trim();
  try{
   const sent=await whatsappClient.sendContactMessage({contact:sendTarget,message,imageBase64:imageBase64||'',imageFilename:imageFilename||'meridian-daily-brief.jpg',imageAsDocument:asDocument});
   if(sent.messageId)outcome={statusCode:200,body:{success:true,messageId:sent.messageId,sentAt:sent.sentAt}};
  }catch(error){logger.error({error:error?.message,stack:error?.stack,contact:sendTarget},'Leave-planning direct contact send failed');/* Any exception after dispatch may have sent. Never auto-repeat as a new message. */}
  try{save(file+'.tmp',{fingerprint,...outcome});fs.renameSync(file+'.tmp',file);}catch{}
  return respondToBrief(res,outcome,{salesReport,contact,cached:false});
 });

 router.post(['/leave-planning/execution-status','/leave-planning/eventa-sales-status','/leave-planning/website-status'],async(req,res)=>{
  if(!identity().ready)return res.status(409).json({ready:false,error:'Reconnect Meridian business WhatsApp.'});
  try {
   if(req.path.endsWith('/website-status')) await whatsappClient.resolveWebsiteGroup(req.body?.contacts,true);
   else if(req.path.endsWith('/eventa-sales-status')) await whatsappClient.resolveWebsiteGroup(req.body?.contacts,true);
   else await whatsappClient.resolveExecutionGroup(req.body?.contacts);
   return res.json({ready:true,sender:EXPECTED_SENDER});
  } catch(error) {
   return res.status(409).json({ready:false,error:error.message});
  }
 });
 router.post(['/leave-planning/send','/leave-planning/send-execution','/leave-planning/send-eventa-sales','/leave-planning/send-website'],async(req,res)=>{
  const key=String(req.get('x-idempotency-key')||''),{groupId,message}=req.body||{};
  const website=req.path==='/leave-planning/send-website';
  const execution=req.path==='/leave-planning/send-execution';
  const sales=req.path==='/leave-planning/send-eventa-sales';
  const blocked=error=>res.status(409).json({success:false,state:'NOT_ATTEMPTED',error});
  const phase=sales && req.body?.livePhase;
  const image=phase && req.body.imageBase64;
  if(phase && !['start','end','page','callback'].includes(phase))return blocked('Invalid chat phase.');
  if(image && (typeof image!=='string'||image.length>7000000||!image.startsWith('iVBORw0KGgo')))return blocked('Invalid chat image.');
  if(!(website ? /^eventa-web:[a-f0-9]{64}$/ : sales ? /^eventa-sales:[a-f0-9]{64}$/ : execution ? /^execution-email:[a-f0-9]{64}$/ : /^leave:[a-zA-Z0-9_:.-]{1,180}$/).test(key)||typeof message!=='string'||!message.trim()||message.length>10000)return blocked('Invalid group notification.');
  const file=path.join(dir,hash(key)+'.json'),fingerprint=hash(JSON.stringify(phase ? {phase,message,image:image||''} : website ? {website:true,message,tag:req.body.tag===true} : {groupId,message}));
  const unknown={statusCode:502,body:{success:false,state:'SEND_ATTEMPTED_UNCONFIRMED'}};
  // Existing durable receipts take precedence even if the connection/group later changes.
  try{const old=JSON.parse(fs.readFileSync(file,'utf8'));if(old.fingerprint!==fingerprint)return blocked('Notification key conflict.');return res.status(old.statusCode).json({...old.body,cached:true});}
  catch(e){if(e.code!=='ENOENT')return res.status(502).json(unknown.body);}
  if(!identity().ready)return blocked('Reconnect Meridian business WhatsApp.');
  let target=groupId,mentions,missingMentions,body=message;
  if(website){
   try{
    ({groupId:target,mentions}=await whatsappClient.resolveWebsiteGroup(req.body.contacts,req.body.tag===true));
    if(mentions.length)body+='\n\n'+mentions.map(id=>'@'+id.split('@')[0]).join(' ');
   }catch(error){return blocked(error.message);}
  } else if(sales){
   // Retain the Eventa endpoint and receipt keys for existing CRM jobs.
   const names=phase==='end'?['Jawa']:phase?[]:['Maria','Marcus'];
   try {
    ({groupId:target,mentions,missingMentions}=await whatsappClient.resolveWebsiteGroup(req.body?.contacts,names.length>0,names,true));
    if(!phase)body+='\n\nFor Maria and Marcus';
    if(mentions.length)body+='\n\n'+mentions.map(id=>'@'+id.split('@')[0]).join(' ');
   } catch(error){return blocked(error.message);}
  } else if(execution){
   try {
    ({groupId:target,mentions,missingMentions}=await whatsappClient.resolveExecutionGroup(req.body?.contacts));
    body+='\n\n'+mentions.map(id=>'@'+id.split('@')[0]).join(' ');
   } catch(error) {return blocked(error.message);}
  }
  try{
   if(!website&&!execution&&!sales){
    const group=selected();
    if(!group||group.id!==groupId)return blocked('Leave Planning group is not configured.');
    if(!(await whatsappClient.listGroups()).some(g=>g.id===groupId))return blocked('Meridian is no longer in the selected group.');
   }
   save(file,{fingerprint,...unknown},'wx');
   const fd=fs.openSync(dir,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  }catch(e){if(e.code==='EEXIST')return res.status(502).json(unknown.body);return blocked('Leave notification storage or group is unavailable.');}
  let outcome=unknown;
  try{const sent=await whatsappClient.sendContactMessage({contact:target,message:body,...(image?{imageBase64:image,imageFilename:'Eventa.png'}:{}),...(mentions?{mentions}:{})});if(sent.messageId)outcome={statusCode:200,body:{success:true,messageId:sent.messageId,sentAt:sent.sentAt,...(missingMentions?{missingMentions}:{})}};}
  catch{/* Any exception after dispatch may have sent. Never retry as a new message. */}
  try{save(file+'.tmp',{fingerprint,...outcome});fs.renameSync(file+'.tmp',file);}catch{}
  return res.status(outcome.statusCode).json(outcome.body);
 });
 // Scheduling routes inherit the authenticated leave-planning boundary.
 router.post('/leave-planning/staff-schedule/:operation',async(req,res)=>{
  res.set('Cache-Control','no-store');
  const {operation}=req.params;
  const {employee,phone,contacts={},target,message,imageBase64,since}=req.body||{};
  if(!['check','replies','send'].includes(operation)||!['payroll','kim','weekly','availability'].includes(target))
   return res.status(422).json({error:'Invalid scheduling request.'});
  const key=String(req.get('x-idempotency-key')||'');
  const blocked=error=>res.status(409).json({success:false,state:'NOT_ATTEMPTED',error});
  const agents={};
  if(target==='availability'){
    const requested=req.body.agents??[{name:employee,phone}];
    if(operation==='replies'||!Array.isArray(requested)||!requested.length||requested.length>4)
      return blocked('Invalid showing agent list.');
    for(const agent of requested){
      const name=agent?.name;
      const number=typeof agent?.phone==='string'?agent.phone.replace(/\D/g,''):'';
      if(!['Olga','Debbie','Kannan','Jawa'].includes(name)||!/^1?\d{10}$/.test(number))
        return blocked('A verified showing agent number is required.');
      if(agents[name]&&agents[name]!==number)return blocked('Conflicting showing agent numbers.');
      agents[name]=number;
    }
  }
  const fingerprint=hash(JSON.stringify([target,target==='availability'&&req.body.agents?agents:employee||'',message||'',imageBase64||'']));
  const file=path.join(dir,hash(key)+'.json');
  const unknown={statusCode:502,body:{success:false,state:'SEND_ATTEMPTED_UNCONFIRMED'}};
  if(operation==='send'){
   if(!/^staff-schedule:[a-f0-9]{64}$/.test(key)||typeof message!=='string'||!message.trim()||message.length>30000||
      (imageBase64 && (target!=='weekly'||typeof imageBase64!=='string'||imageBase64.length>7000000)))return blocked('Invalid scheduling message.');
   try{const old=JSON.parse(fs.readFileSync(file,'utf8'));if(old.fingerprint!==fingerprint)return blocked('Scheduling key conflict.');
    return res.status(old.statusCode).json(old.body);}catch(e){if(e.code!=='ENOENT')return res.status(502).json(unknown.body);}
  }
  if(!identity().ready)return blocked('Meridian WhatsApp is disconnected.');
  let group;
  try{
   group=target==='availability'?await whatsappClient.resolveExecutionGroup(agents,Object.keys(agents)):
      target==='payroll'?await whatsappClient.resolvePayrollGroup(employee,phone):
      await whatsappClient.resolveExecutionGroup(contacts,target==='weekly'?['Jawa','Kim']:['Kim']);
  }catch(e){return blocked(e.message);}
  if(target==='availability' && (group.mentions?.length!==Object.keys(agents).length||new Set(group.mentions).size!==group.mentions.length))
    return blocked('Could not match every showing agent to a distinct group member.');
  if(operation==='check')return res.json({ready:true});
  if(operation==='replies'){
   const from=Date.parse(since);
   if(target!=='payroll'||!Number.isFinite(from)||Date.now()-from>9*86400000)return res.status(422).json({error:'Invalid availability window.'});
   const rows=whatsappClient.listInboundMessages({groupId:group.groupId,since,limit:2001});
   if(rows.length>2000)return res.status(503).json({error:'Reply window exceeds limit.'});
   const normalized = id => String(id || '').replace(/:\d+(?=@)/, '').replace(/@s\.whatsapp\.net$/, '@c.us');
   const authors=new Set((group.replyAuthors || group.mentions).map(normalized));
   const digits=value=>String(value||'').replace(/\D/g,'').replace(/^1(?=\d{10}$)/,'');
   const messages=new Map(rows.map(row=>[row.id,row]));
   const refresh=req.body.refreshHistory===true;
   if(refresh){
    try{
     for(const row of await whatsappClient.payrollHistory(group.groupId,since)){
      if(!messages.has(row.id))messages.set(row.id,row);
     }
    }catch{return res.status(503).json({error:'Payroll chat history unavailable.'});}
   }
   const replies=[], uncertain=[];
   for(const row of messages.values()){
    const author=normalized(row.author || row.senderId);
    if(!author || !row.id || !row.body)continue;
    const lid=author.endsWith('@lid');
    const pn=author.endsWith('@c.us') ? digits(author) : digits(row.resolvedPhone);
    const realPhone=pn && (!lid || pn!==digits(author));
    const reply={id:row.id,receivedAt:row.receivedAt,body:String(row.body).slice(0,1200)};
    if(authors.has(author) || (realPhone && phone && pn===digits(phone))) replies.push(reply);
    else if(lid && !realPhone && /(?:\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|\d[/-]\d)/i.test(reply.body)) uncertain.push(reply);
   }
   return res.json({replies,uncertain,historyChecked:refresh});
  }
  try{save(file,{fingerprint,...unknown},'wx');}catch(e){return e.code==='EEXIST'?res.status(502).json(unknown.body):blocked('Receipt storage unavailable.');}
  let result=unknown;
  try{const sent=await whatsappClient.sendContactMessage({contact:group.groupId,
   message:message+'\n'+group.mentions.map(id=>'@'+id.split('@')[0]).join(' '),mentions:group.mentions,
   ...(imageBase64?{imageBase64,imageFilename:'Meridian-weekly-tours.jpg'}:{})});
   if(sent.messageId)result={statusCode:200,body:{success:true,messageId:sent.messageId,sentAt:sent.sentAt}};
  }catch{ /* Ambiguous delivery must never cause a second message. */ }
  try{save(file+'.tmp',{fingerprint,...result});fs.renameSync(file+'.tmp',file);}catch{}
  return res.status(result.statusCode).json(result.body);
 });
 return router;
}
module.exports={createLeavePlanningRouter};
