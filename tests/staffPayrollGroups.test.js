const test=require('node:test'), assert=require('node:assert/strict');
const {selectPayroll,findPayrollGroup}=require('../src/payrollGroups');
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

test('recovers a verified shared payroll group missing from the local chat list', async () => {
  const id = '123@g.us';
  const client = {
    async getCommonGroups(phoneId) {
      assert.equal(phoneId, '12025550123@c.us');
      return [{user: '123', server: 'g.us'}, {_serialized: id}];
    },
    async getChatById(groupId) {
      assert.equal(groupId, id);
      return {id: {_serialized: id}, isGroup: true, name: 'Old title', groupMetadata: {subject: 'Olga - Payroll'}};
    }
  };
  assert.equal(await findPayrollGroup(client, [], 'Olga', '+12025550123'), id);
  await assert.rejects(findPayrollGroup(client, [g('Olga - Payroll'), g('Olga - Payroll', '2@g.us')], 'Olga', '+12025550123'), /Duplicate/);
  await assert.rejects(findPayrollGroup({...client, getCommonGroups: async () => []}, [], 'Olga', '+12025550123'), /no groups shared/);
  await assert.rejects(findPayrollGroup({...client, getChatById: async () => ({id: {_serialized:id},isGroup:true,name:'Olga - Payroll archived'})}, [], 'Olga', '+12025550123'), /absent from 1/);
  await assert.rejects(findPayrollGroup({...client, getChatById: async () => null}, [], 'Olga', '+12025550123'), /Could not verify/);
});
