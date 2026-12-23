import assert from 'node:assert/strict';

// Only the fixture owns driver-specific setup. Use two physical sessions.
export function registerDialectCases(test,setup){
 test('session ownership, acquisition deadline, lock loss and transfer',async()=>{
   const {pool,dialect,key}=await setup();
   const a=await pool.connect(),b=await pool.connect();
   try{
     await dialect.acquireSessionLock(a,key);
     assert.equal(await dialect.holdsSessionLock(a,key),true);
     assert.equal(await dialect.holdsSessionLock(b,key),false);
     await assert.rejects(dialect.acquireSessionLock(b,key,performance.now()+50));
     await dialect.releaseSessionLock(a,key);
     assert.equal(await dialect.holdsSessionLock(a,key),false);
     await dialect.acquireSessionLock(b,key);
     assert.equal(await dialect.holdsSessionLock(b,key),true);
     await dialect.releaseSessionLock(b,key);
   }finally{a.release(true);b.release(true)}
 });
 test('migration state is shared and finish is conditional',async()=>{
   const {pool,dialect,target}=await setup();
   const session=await pool.connect();
   try{
     const store=dialect.migrationStore(session,target);
     const id={id:'a',index:0};
     await store.ensure();
     await store.start({...id,checksum:'old'});
     await store.finish(id,'failed');
     await assert.rejects(store.finish(id,'applied'));
     await store.start({...id,checksum:'corrected'});
     await store.finish(id,'applied');
     const [row]=await dialect.migrationStore(session,{...target,runnerId:'reader'}).read();
     assert.equal(row.checksum,'corrected');
     assert.equal(row.state,'applied');
     assert.equal(row.dirty,false);
   }finally{session.release(true)}
 });
}
