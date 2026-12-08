const test=require('node:test'), assert=require('node:assert/strict');
const {selectPayroll}=require('../src/payrollGroups');
const g=(name,id=name+'@g.us')=>({name,id});
test('only one active, individual payroll group is eligible',()=>{
 const rows=['Payroll Olga','Payroll Olga archived','Payroll Olga and Debbie','Jawa / Execution','Juana Payroll','Juan Payroll'].map(n=>g(n));
 assert.equal(selectPayroll(rows,'Olga'),'Payroll Olga@g.us');
 assert.equal(selectPayroll(rows,'Juan'),'Juan Payroll@g.us');
 assert.equal(selectPayroll(rows,'Sanjuana'),'Juana Payroll@g.us');
 assert.equal(selectPayroll([g('Teresa - Payaroll')],'Teresa'),'Teresa - Payaroll@g.us');
 assert.throws(()=>selectPayroll([g('Onboarding Olga')],'Olga'));
 assert.throws(()=>selectPayroll([...rows,g('Olga payroll 2')],'Olga'));
 assert.throws(()=>selectPayroll([g('Debbie Payroll','DM@c.us')],'Debbie'));
});
