const test=require('node:test'), assert=require('node:assert/strict');
const {selectPayroll}=require('../src/payrollGroups');
const g=(name,id=name+'@g.us')=>({name,id});
test('only one active, individual payroll group is eligible',()=>{
 const rows=['Payroll Prasad','Payroll Prasad archived','Payroll Prasad and Debbie','Jawa / Execution','Juana Payroll','Juan Payroll'].map(n=>g(n));
 assert.equal(selectPayroll(rows,'Prasad'),'Payroll Prasad@g.us');
 assert.equal(selectPayroll(rows,'Juan'),'Juan Payroll@g.us');
 assert.equal(selectPayroll(rows,'Sanjuana'),'Juana Payroll@g.us');
 assert.equal(selectPayroll([g('Teresa - Payaroll')],'Teresa'),'Teresa - Payaroll@g.us');
 assert.throws(()=>selectPayroll([g('Onboarding Olga')],'Olga'));
 assert.throws(()=>selectPayroll([...rows,g('Prasad payroll 2')],'Prasad'));
 assert.throws(()=>selectPayroll([g('Debbie Payroll','DM@c.us')],'Debbie'));
});

test('routes Kannan and Olga only to their confirmed payroll chats', () => {
  const groups = [g('Kris - Payroll'), g('Kannan Payroll'), g('Olga – Payroll'), g('Olga Payroll 2')];
  assert.equal(selectPayroll(groups, 'Kannan'), 'Kris - Payroll@g.us');
  assert.equal(selectPayroll(groups, 'Olga'), 'Olga – Payroll@g.us');
  assert.throws(() => selectPayroll([g('Kannan Payroll'), g('Kris - Payroll archived')], 'Kannan'), /missing/);
  assert.throws(() => selectPayroll([g('Olga - Payroll', 'contact@c.us')], 'Olga'), /missing/);
  assert.throws(() => selectPayroll([...groups, g('KRIS-PAYROLL', 'other@g.us')], 'Kannan'), /Duplicate/);
});
