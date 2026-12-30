import { extractLiveTurnFileChanges } from "../src/utils/diff-utils.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTimeline, checkSummary, timelineWindow, reduceReceipt, previousQuestion, latestAnswer, rememberPosition } from '../src/store/turn-workspace.ts';
import type { TranscriptItem } from '@agy-link/protocol';

const tool = (name: string, input?: unknown, status: 'completed'|'running'|'failed' = 'completed') =>
  ({id:name, name, input, status});

test('ordered steps win over duplicate tools, hidden UI tools stay out of the timeline', () => {
  const entries = buildTimeline('duplicate', [tool('read_file')], [
    {kind:'thought', text:'first'}, {kind:'tool', toolName:'update_focus'},
    {kind:'tool', toolName:'read_file'}, {kind:'tool', toolName:'edit_file'},
    {kind:'tool', toolName:'run_command', input:{CommandLine:'npm test'}, status:'failed'}
  ]);
  assert.deepEqual(entries.map(e=>e.phase), ['思考','读取','修改','测试']);
  assert.equal(checkSummary(entries)[0].failed,1);
  assert.deepEqual(buildTimeline('',[tool('ask_question'),tool('update_steps')]),[]);
});

test('only bounded, direct check commands contribute to a result, never prose or pipelines', () => {
  const entries=buildTimeline('', [tool('run_command',{command:'pnpm test'}),
    tool('run_command',JSON.stringify({CommandLine:'npm run build'}),'running'),
    tool('python3 -m pytest -q','python3 -m pytest -q','failed'),
    tool('run_command',{cmd:'echo npm test'}),tool('run_command',{cmd:'npm test || true'}),
    tool('run_command',{cmd:'npm test\necho done'}), tool('read_file',{path:'npm test'}),
    tool('run_command',{cmd:'npm test …'}), tool('npm test','unrelated')]);
  assert.deepEqual(checkSummary(entries), [
    {phase:'测试', completed:1, failed:1, other:0},
    {phase:'构建', completed:0, failed:0, other:1}
  ]);
});

test('timeline window keeps only the latest entries, stable indices and failures across pages',()=>{
  const entries=buildTimeline('',Array.from({length:64},(_,i)=>tool('read_file',{},i===1?'failed':'completed')));
  const first=timelineWindow(entries,12,false);
  assert.equal(first.hidden,52);
  assert.deepEqual(first.visible.map(e=>e.index),Array.from({length:12},(_,i)=>52+i));
  assert.equal(timelineWindow(entries,24,false).hidden,40);
  assert.deepEqual(timelineWindow(entries,12,true).visible.map(e=>e.index),[1]);
});

test('RPC acknowledgement is scoped to its request and cannot undo a terminal event',()=>{
  const sent=reduceReceipt(null,{type:'send',request:1});
  assert.equal(sent?.phase,'sending');
  const ack=reduceReceipt(sent,{type:'ack',request:1,started:true});
  assert.equal(ack?.phase,'accepted');
  assert.equal(reduceReceipt(sent,{type:'ack',request:1,started:false})?.phase,'declined');
  assert.equal(reduceReceipt(sent,{type:'reject',request:1})?.phase,'unconfirmed');
  const ended=reduceReceipt(sent,{type:'clear'});
  assert.equal(reduceReceipt(ended,{type:'ack',request:1,started:true}),null);
  assert.equal(reduceReceipt(ack,{type:'reject',request:0}),ack);
  const later=reduceReceipt(ack,{type:'send',request:2});
  assert.equal(reduceReceipt(later,{type:'ack',request:1,started:true}),later);
});

test('navigation skips empty placeholders; the bookmark follows message ids after history prepend',()=>{
  const messages:TranscriptItem[]=[{id:'q',role:'user',content:'one'},{id:'a',role:'assistant',content:'ok'},
    {id:'q2',role:'user',content:'two'},{id:'opt',role:'assistant',content:''},{id:'err',role:'system',content:'err'}];
  assert.equal(previousQuestion(messages,messages.length),'q2');
  assert.equal(previousQuestion(messages,2),'q');
  assert.equal(previousQuestion(messages,0),null);
  assert.equal(latestAnswer(messages),'a');
  assert.equal(latestAnswer(messages.slice(2)),null);
  const marks=new Map();
  rememberPosition(marks,'mac::a',{id:'q2',offset:34});
  assert.equal(marks.get('other::a'),undefined);
  assert.equal([messages[0],...messages].findIndex(m=>m.id===marks.get('mac::a').id),3);
  for(let i=0;i<80;i++) rememberPosition(marks,`mac::${i}`,{id:'q',offset:0});
  assert.equal(marks.size,40);
});

test('reading targets ignore thought-only placeholders and file counts deduplicate relative and absolute paths',()=>{
  assert.equal(latestAnswer([{id:'thinking',role:'assistant',content:'<thought>working</thought>'}]),null);
  const changes = extractLiveTurnFileChanges([
    tool('file changes',[{path:'src/card.ts'}]),tool('file changes',[{path:'/demo/src/card.ts'}])
  ],'/demo');
  assert.equal(changes.length,1);
});
