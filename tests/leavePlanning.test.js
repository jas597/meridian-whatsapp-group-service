const test=require('node:test'),assert=require('node:assert/strict'),request=require('supertest'),express=require('express'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createLeavePlanningRouter}=require('../src/routes/leavePlanningRoutes');
function setup(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'leave-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const client={getSenderIdentity:()=>({phone:'13362186470',status:'ready'}),listGroups:async()=>[{id:'leave@g.us',name:'Leave Planning'}],sendContactMessage:async()=>({messageId:'m1',sentAt:'2026-11-10'})};const app=express();app.use(express.json());app.use(createLeavePlanningRouter({whatsappClient:client,env:{LEAVE_PLANNING_SECRET:'test-only',LEAVE_PLANNING_STORAGE_PATH:dir}}));return {app,client,dir};}
const auth=r=>r.set('Authorization','Bearer test-only');
async function configure(app){return auth(request(app).post('/leave-planning/group')).send({groupId:'leave@g.us'});}
const send=(app,key='leave:new:example',message='Recorded leave')=>auth(request(app).post('/leave-planning/send')).set('X-Idempotency-Key',key).send({groupId:'leave@g.us',message});
test('requires auth and exact business sender',async t=>{const {app,client}=setup(t);assert.equal((await request(app).get('/leave-planning/status')).status,401);client.getSenderIdentity=()=>({phone:'917397397626',status:'ready'});assert.equal((await configure(app)).status,409);});
test('lists groups and validates selected membership',async t=>{const {app}=setup(t);assert.equal((await auth(request(app).get('/leave-planning/status'))).body.groups[0].name,'Leave Planning');assert.equal((await auth(request(app).post('/leave-planning/group')).send({groupId:'unknown@g.us'})).status,422);assert.equal((await configure(app)).status,200);});
test('persistent duplicate protection and changed-payload conflict',async t=>{const {app,client,dir}=setup(t);let calls=0;client.sendContactMessage=async p=>{calls++;assert.equal(p.contact,'leave@g.us');return {messageId:'m1'};};await configure(app);assert.equal((await send(app)).status,200);assert.equal((await send(app)).body.cached,true);assert.equal((await send(app,'leave:new:example','Changed')).status,409);assert.equal(calls,1);assert.ok(fs.readdirSync(dir).length>=2);});
test('uncertain sends are durable and never repeated',async t=>{const {app,client}=setup(t);let calls=0;client.sendContactMessage=async()=>{calls++;throw Error('Connection lost after dispatch');};await configure(app);assert.equal((await send(app)).body.state,'SEND_ATTEMPTED_UNCONFIRMED');assert.equal((await send(app)).body.cached,true);assert.equal(calls,1);});
test('group must be configured and still be joined',async t=>{const {app,client}=setup(t);assert.equal((await send(app)).body.state,'NOT_ATTEMPTED');await configure(app);client.listGroups=async()=>[];assert.equal((await send(app)).body.state,'NOT_ATTEMPTED');});
test('pairing stays authenticated and exposes only the existing QR',async t=>{const {app,client}=setup(t);client.getStatus=()=> 'qr_required';client.getQrDataUrl=()=> 'data:image/png;base64,dGVzdA==';client.initializeWhatsApp=()=>{throw Error('Do not reset a paired session');};assert.equal((await request(app).post('/leave-planning/pairing')).status,401);const r=await auth(request(app).post('/leave-planning/pairing'));assert.equal(r.status,200);assert.equal(r.body.qrDataUrl,'data:image/png;base64,dGVzdA==');});

test('Eventa delivers once to Sales with the verified mentions when one tag is unavailable',async t=>{
  const {app,client}=setup(t);
  let sends=0;
  client.resolveSalesGroup=async (_contacts,allowPartial)=>{
    if(!allowPartial)throw Error("Could not verify Marcus's WhatsApp membership in Sales.");
    return {groupId:'sales@g.us',mentions:['maria@lid'],missingMentions:['Marcus']};
  };
  client.sendContactMessage=async ({contact,mentions,message})=>{
    assert.equal(contact,'sales@g.us');assert.deepEqual(mentions,['maria@lid']);
    assert.ok(message.includes('For Maria and Marcus'));sends++;return {messageId:'sample'};
  };
  const send=()=>auth(request(app).post('/leave-planning/send-eventa-sales'))
    .set('X-Idempotency-Key','eventa-sales:'+'a'.repeat(64)).send({message:'Sample existing inquiry'});
  assert.deepEqual((await send()).body.missingMentions,['Marcus']);
  assert.equal((await send()).body.cached,true);assert.equal(sends,1);
});

test('reads only recognized manual tour updates from the unique Sales group',async t=>{
  const {app,client}=setup(t);
  const window={start:'2026-12-03T05:00:00Z',end:'2026-12-04T00:00:00Z'};
  const read=()=>auth(request(app).post('/leave-planning/sales-tour-updates')).send(window);
  assert.equal((await read()).status,409);
  client.listGroups=async()=>[{id:'sales@g.us',name:'Sales'}];
  client.listInboundMessages=({groupId})=>{
    assert.equal(groupId,'sales@g.us');
    return ['Walk-in | Example Person | 2026-12-03 | 14:30','unrelated private discussion',
      'Tour done | Example Person | 2026-12-03 | 43:00'].map(body=>({body,receivedAt:'2026-12-03T19:30:00Z'}));
  };
  const response=await read();
  assert.equal(response.status,200);
  assert.deepEqual(response.body.updates,[{type:'walk in',client:'Example Person',date:'2026-12-03',time:'14:30',receivedAt:'2026-12-03T19:30:00Z'}]);
});

test('report receipt checks are scoped to an existing outgoing Sales brief',async t=>{
 const {app,client}=setup(t);
 client.listGroups=async()=>[{id:'sales@g.us',name:'Sales'}];
 client.sendContactMessage=async({imageAsDocument})=>{assert.equal(imageAsDocument,true);return {messageId:'true_sales@g.us_report'};};
 const key='brief:sales-sample-document-test', receipt=()=>auth(request(app).post('/leave-planning/sales-brief-receipt')).send({reportKey:key});
 assert.equal((await receipt()).status,404);
 assert.equal((await request(app).post('/leave-planning/sales-brief-receipt').send({reportKey:key})).status,401);
 assert.equal((await auth(request(app).post('/leave-planning/sales-brief-receipt')).send({reportKey:'brief:private'})).status,422);
 const send=(contact)=>auth(request(app).post('/leave-planning/send-contact')).set('X-Idempotency-Key',key).send({contact,message:'TEST',imageBase64:'abc',imageFilename:'test.jpg',imageAsDocument:true});
 assert.equal((await send('other@g.us')).status,409);
 let submissions=0;
 const submit=client.sendContactMessage;
 client.sendContactMessage=async payload=>{submissions++;return submit(payload);};
 client.salesPostingStatus=async()=>({senderMember:false});
 assert.equal((await send('sales@g.us')).body.state,'NOT_ATTEMPTED');
 assert.equal(submissions,0);
 client.salesPostingStatus=async()=>({senderMember:true,adminsOnly:true,senderAdmin:false});
 assert.equal((await send('sales@g.us')).body.state,'NOT_ATTEMPTED');
 assert.equal(submissions,0);
 client.salesPostingStatus=async()=>({senderMember:true});
 client.salesBriefReceipt=async(group,id)=>{assert.equal(group,'sales@g.us');assert.equal(id,'true_sales@g.us_report');return {found:true,ack:1,deliveredCount:0};};
 assert.equal((await send('sales@g.us')).body.state,'DELIVERY_PENDING');
 assert.equal((await receipt()).body.deliveredCount,0);
 client.salesBriefReceipt=async()=>({found:true,ack:-1,deliveredCount:0});
 assert.equal((await send('sales@g.us')).body.state,'WHATSAPP_REJECTED');
 client.salesBriefReceipt=async()=>({found:true,ack:1,deliveredCount:2});
 assert.equal((await send('sales@g.us')).body.delivery,'received');
 assert.equal(submissions,1);
 client.listGroups=async()=>[{id:'different@g.us',name:'Sales'}];
 assert.equal((await receipt()).status,409);
});

test('payroll reconciles aliases and late history, isolating uncertain authors',async t=>{
 const {app,client}=setup(t);
 client.resolvePayrollGroup=async()=>({groupId:'test@g.us',mentions:['100@c.us'],replyAuthors:['100@c.us','201@lid']});
 const stamp=new Date().toISOString();
 const row=(id,author,extra={})=>({id,author,body:'Friday off',receivedAt:stamp,...extra});
 client.listInboundMessages=()=>[row('a','201@lid'),row('b','202@lid',{resolvedPhone:'202'}),row('c','555@c.us')];
 client.payrollHistory=async g=>{assert.equal(g,'test@g.us');return [row('a','201@lid'),row('d','100@s.whatsapp.net')];};
 const get=()=>auth(request(app).post('/leave-planning/staff-schedule/replies')).send({target:'payroll',employee:'Debbie',phone:'100',since:stamp,refreshHistory:true});
 const r=await get();assert.equal(r.status,200);assert.equal(r.body.historyChecked,true);
 assert.deepEqual(r.body.replies.map(x=>x.id),['a','d']);assert.deepEqual(r.body.uncertain.map(x=>x.id),['b']);
 client.payrollHistory=async()=>{throw Error('disconnected')};assert.equal((await get()).status,503);
});

test('Website chat alerts use the dedicated group, preserve both tags, and deduplicate sends', async t => {
  const {app, client} = setup(t);
  const sent = [];
  client.resolveWebsiteGroup = async (_contacts, tag) => ({
    groupId:'website@g.us', mentions:tag ? ['maria@lid','marcus@lid'] : []
  });
  client.sendContactMessage = async payload => {
    sent.push(payload);
    return {messageId:'demo-' + sent.length};
  };
  const post = (key, tag) => auth(request(app).post('/leave-planning/send-website'))
    .set('X-Idempotency-Key', 'eventa-web:' + key.repeat(64))
    .send({groupId:'sales@g.us', message:'Sample notice', tag});
  assert.equal((await post('a',false)).status,200);
  assert.equal((await post('b',true)).status,200);
  assert.equal((await post('b',true)).body.cached,true);
  assert.equal((await post('b',false)).status,409);
  assert.deepEqual(sent.map(p=>p.contact),['website@g.us','website@g.us']);
  assert.deepEqual(sent.map(p=>p.mentions),[[],['maria@lid','marcus@lid']]);
  client.resolveWebsiteGroup = async () => { throw Error('Website-Eventa group unavailable'); };
  assert.equal((await post('c',true)).body.state,'NOT_ATTEMPTED');
  assert.equal(sent.length,2);
});
