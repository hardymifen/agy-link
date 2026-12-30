import test from 'node:test';
import assert from 'node:assert/strict';
import { groupActivity, observeCodexReply, observeSnapshot, observeTurn, reconcileActivity, transcriptFailure } from '../src/store/session-activity.ts';
import type { SessionSummary } from '@agy-link/protocol';
const row = (id: string, flags: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId: id, title: id, cwd: '/', updatedAt: '2026-12-30T01:00:00Z',
  source: 'brain', meta: { sessionId: id }, ...flags
});
const done = {kind:'turn_done', stopReason:'end_turn'};
const completion = observeTurn(new Map(), 'mac', 'a', done, 100);
const empty = new Set<string>();

test('only explicit successful turns qualify, not idle, unread, cancelled or unconfirmed events', () => {
  for (const event of [{kind:'turn_done'},{...done, uncertain:true},{...done,stopReason:'cancelled'}, {kind:'run_state',running:false}]) {
    const index = observeTurn(new Map(), 'mac', 'a', event, 20);
    assert.equal(groupActivity([row('a',{unread:true})], 'mac', index, empty, empty).completed.length, 0);
  }
  assert.equal(groupActivity([row('a')], 'mac', completion, empty, empty).completed.length, 1);
  assert.equal(groupActivity([row('a')], 'other', completion, empty, empty).completed.length, 0);
});

test('approval beats running, paused queue needs attention and active children count without duplicates', () => {
  const rows = [row('a',{running:true}),row('b',{sideQuestions:[{conversationId:'sq',running:true,title:'child'}]}),row('c'),row('d',{activeTaskCount:2}),row('e',{meta:{sessionId:'e',archived:true},running:true}),row('f',{meta:{sessionId:'f',deleted:true},running:true})];
  const groups = groupActivity(rows, 'mac', completion, new Set(['a']), new Set(['c']));
  assert.deepEqual(groups.attention.map(i=>i.session.sessionId), ['a','c']);
  assert.deepEqual(groups.running.map(i=>i.session.sessionId), ['b','d']);
  assert.deepEqual(groups.completed, []);
});

test('failure summaries are allowlisted, ambiguous stops require checking, and a new turn supersedes old results', () => {
  const index = observeTurn(completion,'mac','a',{kind:'error',message:'oauth2 timeout PRIVATE_TEXT'},110);
  const [failure] = groupActivity([row('a')],'mac',index,empty,empty).attention;
  assert.match(failure.summary,/授权/);
  assert.doesNotMatch(JSON.stringify([...index]),/PRIVATE_TEXT/);
  const uncertain = observeTurn(index,'mac','a',{...done,uncertain:true},120);
  assert.match(groupActivity([row('a')],'mac',uncertain,empty,empty).attention[0].summary,/确认/);
  const fresh = observeTurn(uncertain,'mac','a',{kind:'turn_start'},130);
  assert.equal(groupActivity([row('a')],'mac',fresh,empty,empty).attention.length,0);
});

test('only terminal system failures count; retries, user text and resolved failures do not', () => {
  const err = {role:'system' as const,id:'brain-err-1',content:'模型回复中断：oauth2 deadline exceeded'};
  assert.match(transcriptFailure([err],false) ?? '',/授权/);
  assert.equal(transcriptFailure([err],true),null);
  assert.equal(transcriptFailure([{...err,role:'user'}],false),null);
  assert.equal(transcriptFailure([err,{role:'assistant',id:'a',content:'ok'}],false),null);
  assert.equal(transcriptFailure([{role:'assistant',id:'a',content:'ok'},{...err,content:'Codex 执行失败：Reconnecting... 1/5'}],false),null);
});

test('order is by observed completion not pinning; a newer summary invalidates a bound outcome', () => {
  const rows = [row('a'),row('b')];
  const index = reconcileActivity(observeTurn(completion,'mac','b',done,200),'mac',rows);
  assert.deepEqual(groupActivity(rows,'mac',index,empty,empty).completed.map(i=>i.session.sessionId),['b','a']);
  const fresh = reconcileActivity(index,'mac',[row('a',{updatedAt:'later'}),row('b',{running:true})]);
  assert.equal(groupActivity(rows,'mac',fresh,empty,empty).completed.length,0);
});

test('a list request started before an outcome cannot erase or bind that outcome', () => {
  assert.equal(reconcileActivity(completion, 'mac', [row('a',{running:true})], 99), completion);
  assert.equal(reconcileActivity(completion, 'mac', [], 100), completion);
  assert.equal(reconcileActivity(completion, 'mac', [row('a')], 99), completion);
});

test('desktop idle needs a fresh assistant reply, never the last user question or a stale snapshot', () => {
  const signal = observeTurn(new Map(), 'mac', 'a', {...done, via:'desktop'}, 110);
  const assistant = [{role:'assistant' as const,id:'1',content:'ok'}];
  const result = (i: typeof signal) => groupActivity([row('a')], 'mac', i, empty, empty).completed.length;
  assert.equal(result(signal), 0);
  assert.equal(result(observeSnapshot(signal, 'mac', 'a', assistant, 90)), 0);
  assert.equal(result(observeSnapshot(signal, 'mac', 'a', assistant, 120)), 1);
  assert.equal(result(observeSnapshot(signal, 'mac', 'a', [{role:'user',id:'2',content:'?'}], 120)), 0);
  const failed = observeSnapshot(signal, 'mac', 'a', [{role:'system',id:'3',content:'模型回复中断：oauth2 sensitive'}], 120);
  assert.equal(groupActivity([row('a')], 'mac', failed, empty, empty).attention[0].summary, '模型授权异常');
  assert.equal(observeTurn(failed, 'mac', 'a', {...done, via:'desktop'}, 130), failed);
  assert.doesNotMatch(JSON.stringify([...failed]),/sensitive/);
});

test('stream events do not update the index; a removed computer loses only its own outcomes', () => {
  const index = observeTurn(completion, 'other', 'a', done, 120);
  assert.equal(observeTurn(index, 'mac', 'a', {kind:'text_delta'}, 130), index);
  const remaining = reconcileActivity(index,'mac',[]);
  assert.deepEqual([...remaining.keys()], ['other::a']);
});

test('Codex completion requires a matching non-empty reply and an end signal in either order', () => {
  const signal = {...done, via:'codex'};
  const user = {id:'codex-u-456',role:'user' as const,content:'private question'};
  const reply = {id:'codex-a-456',role:'assistant' as const,content:'private answer'};
  const count = (i: typeof completion) => groupActivity([row('a')], 'mac', i, empty, empty).completed.length;
  const pending = observeTurn(new Map(), 'mac', 'a', signal, 10);
  assert.equal(count(pending),0);
  for (const items of [[user], [user,{...reply,content:''}], [user,{...reply,id:'codex-a-123'}]]) {
    assert.equal(count(observeCodexReply(pending, 'mac', 'a', items, 11)), 0);
  }
  const complete = observeCodexReply(pending, 'mac', 'a', [user,reply], 11);
  assert.equal(count(complete), 1);
  assert.doesNotMatch(JSON.stringify([...complete]), /private/);
  const early = observeCodexReply(new Map(), 'mac', 'a', [user,reply], 10);
  assert.equal(count(early),0);
  assert.equal(count(observeTurn(early, 'mac', 'a', signal, 11)), 1);
  assert.equal(count(observeTurn(early, 'mac', 'a', {...signal,stopReason:'cancelled'}, 11)),0);
});

test('the activity index stays bounded', () => {
  let index = completion;
  for (let i = 0; i < 205; i++) index = observeTurn(index, 'mac', String(i), done, i);
  assert.equal(index.size,200);
  assert.equal(index.has('mac::a'),false);
});
