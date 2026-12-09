const staff = ['Brian','Olga','Kannan','Debbie','Dulce','Prasad','Teresa','Sanjuana','Jawa','Rolando','Juan','Mark'];
const aliases = {Teresa:['teresa','terasa'],Sanjuana:['sanjuana','juana'],Kannan:['kannan','kanna']};
const confirmedTitles = {Kannan: 'kris - payroll', Olga: 'olga - payroll'};
function normalizeTitle(title) {
  return String(title).normalize('NFKC').toLowerCase().trim()
    .replace(/[\u200e\u200f]/g, '').replace(/\s*[-\u2010-\u2015]\s*/g, ' - ').replace(/\s+/g, ' ').trim();
}
function selectPayroll(groups, employee) {
  if (!staff.includes(employee)) throw new Error('Unknown payroll recipient.');
  const title = confirmedTitles[employee];
  if (title) {
    const confirmed = groups.filter(group => group.id.endsWith('@g.us') && normalizeTitle(group.name) === title);
    if (confirmed.length !== 1) {
      if (confirmed.length) throw new Error('Duplicate confirmed payroll group for '+employee+'.');
      const error = new Error('Confirmed payroll group for '+employee+' is missing from the connected WhatsApp directory.');
      error.code = 'PAYROLL_GROUP_MISSING';
      throw error;
    }
    return confirmed[0].id;
  }
  const matches = groups.filter(group => {
    const words = String(group.name).normalize('NFKD').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const has = person => (aliases[person] || [person.toLowerCase()]).some(word => words.includes(word));
    const payroll = words.includes('payroll') || (employee === 'Teresa' && words.join(' ') === 'teresa payaroll');
    return group.id.endsWith('@g.us') && payroll && has(employee)
      && !staff.some(person => person !== employee && has(person))
      && !words.some(word => ['old','archive','archived','test','training','former'].includes(word));
  });
  if (matches.length !== 1) throw new Error('Could not identify one active payroll group for '+employee+'.');
  return matches[0].id;
}
// Newly joined chats may be absent from the paired device's chat list.
async function findPayrollGroup(client, groups, employee, phone) {
  try {
    return selectPayroll(groups, employee);
  } catch (error) {
    if (error.code !== 'PAYROLL_GROUP_MISSING' || !/^\+?[1-9]\d{7,14}$/.test(phone || '')) throw error;
  }

  const phoneId = phone.replace(/^\+/, '') + '@c.us';
  const common = await client.getCommonGroups(phoneId);
  const ids = new Set();
  for (const entry of common) {
    const id = typeof entry === 'string' ? entry : entry?._serialized || (entry?.user && entry?.server && entry.user+'@'+entry.server);
    if (typeof id !== 'string' || !id.endsWith('@g.us')) throw new Error('WhatsApp returned an unreadable shared group for '+employee+'.');
    ids.add(id);
  }
  if (!ids.size) throw new Error('WhatsApp reports no groups shared with the saved number for '+employee+'.');
  const shared = await Promise.all([...ids].map(async id => {
    const chat = await client.getChatById(id);
    if (!chat?.isGroup || chat.id?._serialized !== id) throw new Error('Could not verify a shared group for '+employee+'.');
    const name = chat.groupMetadata?.subject || chat.name;
    if (!name) throw new Error('Could not read the name of a shared group for '+employee+'.');
    return {id, name};
  }));
  try {
    return selectPayroll(shared, employee);
  } catch (error) {
    if (error.code === 'PAYROLL_GROUP_MISSING') {
      throw new Error('Confirmed payroll group absent from '+ids.size+' WhatsApp groups shared with '+employee+'.');
    }
    throw error;
  }
}
module.exports = {selectPayroll, findPayrollGroup};
