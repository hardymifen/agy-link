import test from 'node:test';
import assert from 'node:assert/strict';
import { RouteMeter, routeProtocols } from '../src/store/route-meter.ts';

test('route is negotiated, not inferred from latency, stale samples cannot survive reconnect', () => {
  const r = new RouteMeter(); let count = 0;
  const off = r.subscribe(() => {count++;});
  r.open(routeProtocols[0]); r.ping(100); r.pong(101.1);
  assert.deepEqual(r.read(),{route:'public',ms:1});
  r.ping(102); r.close(); r.pong(111); assert.equal(r.read(),null);
  r.open(routeProtocols[1]); r.pong(115); assert.deepEqual(r.read(),{route:'lan',ms:null});
  r.ping(300);r.pong(1300);assert.deepEqual(r.read(),{route:'lan',ms:1000});
  off();r.close();assert.equal(count,5);
});
test('unknown protocol, overlapping heartbeats and suspended phones', () => {
  const r = new RouteMeter();r.open('');r.ping(1);r.ping(5);r.pong(12);
  assert.deepEqual(r.read(),{route:'unknown',ms:11});r.pong(16);assert.equal(r.read()?.ms,11);
  r.ping(17);r.pong(30000);assert.equal(r.read()?.ms,null);
});

test('real client advertises both routes and does not reuse a previous socket measurement', async () => {
  const {createRequire} = await import('node:module');
  const {fileURLToPath} = await import('node:url');
  const load = createRequire(import.meta.url);
  const esbuild = createRequire(load.resolve('vite'))('esbuild');
  const result = await esbuild.build({entryPoints:[fileURLToPath(new URL('../src/store/link-client.ts',import.meta.url))],write:false,bundle:true,format:'esm',platform:'neutral',mainFields:['module','main']});
  const {AgyLinkClient} = await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'));
  const root=globalThis as any, prevWindow=root.window,prevWS=root.WebSocket;
  const sockets:any[]=[];
  class Socket {
    static OPEN=1; static CLOSED=3; static CONNECTING=0;
    readyState=0; protocol=''; sent:any[]=[]; offers?:string[];
    constructor(url:string,offers?:string[]){this.offers=offers;sockets.push(this);}
    close(){this.readyState=3;}
    send(data:string){this.sent.push(JSON.parse(data));}
  }
  root.window={location:{protocol:'https:',host:'example.tail-test.ts.net:10000'},__AGY_LINK_BASE__:'/agy',setTimeout,clearTimeout,setInterval,clearInterval};root.WebSocket=Socket;
  const cli=new AgyLinkClient({identityKeyPair:{publicJwk:{}},clientName:'test',clientId:'test'});
  try {
    cli.connect(); const first=sockets[0];assert.deepEqual(first.offers,routeProtocols);
    first.readyState=1;first.protocol='agy-lan-v1';first.onopen();await cli.sendHello();
    assert.equal(first.sent.at(-1).type,'ping');
    const pong={data:JSON.stringify({kind:'control',type:'pong'})};first.onmessage(pong);
    assert.equal(cli.routeMeter.read().route,'lan');assert.ok(cli.routeMeter.read().ms>=1);
    cli.forceReconnect();assert.equal(cli.routeMeter.read(),null);
    const second=sockets[1];second.readyState=1;second.protocol='agy-public-v1';second.onopen();first.onmessage(pong);
    assert.deepEqual(cli.routeMeter.read(),{route:'public',ms:null});
    cli.forceReconnect();sockets[2].onclose({code:1006});cli.forceReconnect();assert.equal(sockets[3].offers,undefined);
  } finally {cli.destroy();root.window=prevWindow;root.WebSocket=prevWS;}
});
