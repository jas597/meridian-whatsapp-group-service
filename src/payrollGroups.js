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
      throw new Error(confirmed.length ? 'Duplicate confirmed payroll group for '+employee+'.' : 'Confirmed payroll group for '+employee+' is missing from the connected WhatsApp directory.');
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
module.exports={selectPayroll};
