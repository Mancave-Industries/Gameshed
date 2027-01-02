import test from 'node:test';
import assert from 'node:assert/strict';
import { digitalHealth, dailyHealth, products } from '../public/digital-health.js';
import { createHarness } from './harness.mjs';
const date='2027-01-02';
const p=products[0];
function fixtures({missingToday=false,gap=false,brokenLast=false}={}){
  const days={};
  for(let i=0;i<34;i++){
    const d=new Date(Date.UTC(2027,0,1+i)).toISOString().slice(0,10);
    if((missingToday&&d===date)||(gap&&i===5))continue;
    days[d]={standard:'q2-standard-'+d};
  }
  return async url=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/daily.json'))return Response.json({days});
    if(path.endsWith('/release.json'))return Response.json({day:'2027-01-01',reserve:33,revision:'a'.repeat(40)});
    if(path.includes('/puzzles/q2-standard-')){
      const id=path.split('/').at(-1).replace('.json','');
      if(brokenLast&&id.endsWith('2027-02-03'))return new Response('',{status:404});
      return Response.json({id,tier:'standard',entries:Array(6).fill({})});
    }
    const match=products.find(x=>x.url===url);
    return new Response(match?.name||'Game Shed',{status:200});
  };
}
test('uses current UK date, not the build receipt; counts contiguous reserve and archive',async()=>{
  const result=await dailyHealth(p,date,fixtures());
  assert.equal(result.reserve,32);
  assert.equal(result.archive,2);
  assert.equal(result.through,'2027-02-03');
  assert(result.checks.every(c=>c.status==='pass'));
});
test('gaps, missing today and missing final file are not healthy',async()=>{
  const gap=await dailyHealth(p,date,fixtures({gap:true}));assert.equal(gap.reserve,3);assert.equal(gap.checks[1].status,'warn');
  const missing=await dailyHealth(p,date,fixtures({missingToday:true}));assert.equal(missing.checks[0].status,'fail');
  const broken=await dailyHealth(p,date,fixtures({brokenLast:true}));assert.equal(broken.checks[1].status,'fail');
});
test('UK summer date, failed checks, held products and unavailable CI are distinct',async()=>{
  const result=await digitalHealth({github:async()=>{throw Error('denied')},token:'test',fetcher:fixtures(),now:new Date('2027-07-01T23:30:00Z')});
  assert.equal(result.today,'2027-07-02');
  assert.equal(result.entries.find(x=>x.id==='deceivers').status,'held');
  assert.equal(result.entries.find(x=>x.id==='science').status,'development');
  assert.equal(result.entries.find(x=>x.id==='quyptick').status,'fail');
  assert.equal(result.entries.find(x=>x.id==='wordstrike').status,'unknown');
});
test('private digital health API requires authenticated session, no external probes on rejection',async t=>{
  const h=await createHarness();t.after(h.restore);
  assert.equal((await h.request('/api/digital-health')).status,401);
  assert.deepEqual(h.blocked,[]);
});
