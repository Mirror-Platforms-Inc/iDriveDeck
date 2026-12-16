// From the checkout root, run   node --test source/tools/ShiftLab.test.cjs
// Requires Node 18+ and the adjacent ShiftLab.html. No npm packages or car needed.
// Run only the packaged model in a fresh context. All data here is synthetic.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, 'ShiftLab.html'), 'utf8');
const source = html.match(/<script\b[^>]*\bid=["']model["'][^>]*>([\s\S]*?)<\/script>/i);
assert.ok(source, 'Expected the inline ShiftLab model');
const {Shift: S, parseLog, sampleDrive, rowIndex, sampleAt, gearChanges, estimate, shiftBaseline} =
  vm.runInNewContext(source[1] + '\n;({Shift, parseLog, sampleDrive, rowIndex, sampleAt, gearChanges, estimate, shiftBaseline})', {},
    {filename: 'ShiftLab.html#model', timeout: 2000});

const close = (n, expected) => assert.ok(Math.abs(n - expected) < 0.00001);

test('MHD comments, BOM, Windows line endings, CSV quotes, escaped text, idle RPM and relative time', () => {
  const rows = parseLog('\uFEFF# MHD\r\n// note\r\n"Time","RPM (rpm)",Gear (-),Boost target (PSI),Boost (PSI),Oil temp (*F),Transmission temp (*F),Speed (mph),Note\r\n10,0,,18,-3,212,122,0,"say ""Hi"", then go"\r\n10.25,2300,3,19,4,212,140,36,\r\n');
  assert.deepEqual({...rows[0]}, {t:0,rpm:0,gear:null,boost:-3,oil:100,trans:50,pedal:null,speed:0});
  assert.deepEqual({...rows[1]}, {t:.25,rpm:2300,gear:3,boost:4,oil:100,trans:60,pedal:null,speed:36});
});

test('metric semicolon CSV, decimal comma, milliseconds, units and pressure conversions', () => {
  for (const [unit, value] of [['bar','1,0'], ['mbar','1000'], ['kPa','100'], ['hPa','1000']]) {
    const rows = parseLog(`sep=;\nTime [ms];Engine speed (rpm);Boost (${unit});Oil temperature (°C);Trans oil temp (C);Vehicle speed (km/h)\n1000;1500;${value};67,5;80;160,9344\n1500;1700;1;70;85;161`);
    close(rows[0].boost, 14.503774);
    close(rows[0].speed, 100);
    assert.equal(rows[0].oil,67.5);
    assert.equal(rows[0].trans,80);
    assert.equal(rows[1].t,.5);
  }
});

test('unknown units, targets, absolute pressure and invalid readings stay blank', () => {
  const rows = parseLog('Time\tRPM\tBoost target (psi)\tBoost absolute (psi)\tGear\tOil temp\tSpeed\n0\t750\t20\t14\t3.5\t130\t55\n1\t=1+2\t15\t12\t9\t190\t60');
  assert.deepEqual({...rows[1]}, {t:1,rpm:null,gear:null,boost:null,oil:null,trans:null,pedal:null,speed:null});
  assert.equal(rows[0].gear,null);
});

test('fails on missing columns, malformed rows, broken quotes, nonmonotonic or invalid samples', () => {
  for(const bad of ['Time,Speed\n0,23\n1,34','Time,RPM\n1,300','Time,RPM\n1,300\n2','Time,RPM\n1,200\n2,"200','Time,RPM\n1,200\n1,300','Time,RPM\n1,200\n0,300','Time,RPM\n1,200\n,300','Time,RPM\n1,\n2,NaN','Time,RPM\n1,2e999\n2,-4']) assert.throws(()=>parseLog(bad));
});

test('bounds input length and sample count', () => {
  assert.throws(()=>parseLog(' '.repeat(8*1024*1024+1)),/8 MB/);
  assert.throws(()=>parseLog('Time,RPM\n'+Array.from({length:100001},(_,i)=>i+',800').join('\n')),/100,000/);
});

test('read accelerator percent independently of throttle and ignore invalid samples', () => {
  for (const column of ['Accel Ped. Pos. (%)', 'Accelerator Pedal Position [%]', 'Pedal pos (%)']) {
    const rows = parseLog([
      'Time,RPM,Throttle Position (%),' + column,
      '1,900,12,0', '2,1800,99,37.5', '3,1900,80,100',
      '4,2000,50,', '5,2200,50,-1', '6,2300,50,101'
    ].join('\n'));
    assert.deepEqual(Array.from(rows, s => s.pedal), [0,37.5,100,null,null,null]);
  }
  const rows = parseLog('Time,RPM,Throttle Position (%),Pedal position\n0,800,50,40\n1,900,50,40');
  assert.equal(rows[0].pedal, null);
});

test('Synthetic profiles are independent and round-trip', () => {
  const p = S.fresh();
  assert.equal(S.validate(p).length, 0);
  assert.deepEqual(S.importJSON(JSON.stringify(p)), p);
  const original = S.fresh();
  p.load[0] = 1; p.up[0][0] = 0; p.down[1][2] = null;
  assert.deepEqual(S.fresh(), original);
});

test('Reject invalid shape, out-of-range values and extra fields', () => {
  for (const edit of [
    p => p.format = 'x', p => p.version = '1', p => p.unit = 'mph', p => p.extra = 3,
    p => delete p.up, p => p.down.pop(), p => p.load[2] = 45, p => p.up[1] = {},
    p => p.down[1].push(0), p => p.up[2][1] = -1, p => p.up[6][4] = 351,
    p => p.up[0][0] = '15', p => p.up[0][0] = Infinity, p => p.up[0][0] = NaN
  ]) {
    const p = S.fresh(); edit(p);
    assert.ok(S.validate(p).length);
    assert.throws(() => S.importJSON(JSON.stringify(p)));
  }
  for (const input of ['null', '[1]', '{}', '{', ' '.repeat(65537), '{"__proto__":{}}'])
    assert.throws(() => S.importJSON(input));
});

test('Validate per-load hysteresis and ordering on both directions', () => {
  const p = S.fresh();
  p.up[0][0] = p.down[0][0] + 3;
  assert.equal(S.validate(p).length, 0);
  p.up[0][0] -= 0.01;
  assert.match(S.validate(p).join(), /3 km/);
  for (const d of ['up','down']) {
    const a = S.fresh();
    a[d][0][1] = a[d][0][0];
    assert.equal(S.validate(a).length, 0);
    a[d][0][1] -= 0.1;
    assert.match(S.validate(a).join(), /load rises/);
    const b = S.fresh();
    b[d][1][0] = b[d][0][0];
    assert.match(S.validate(b).join(), /must exceed/);
  }
});

test('Interpolate, hold in the deadband, step one gear and respect end gears', () => {
  const p = S.fresh();
  for (let i = 0; i < 7; i++) {
    for (let j = 0; j <= 4; j++) {
      const load = j * 25, up = p.up[i][j], down = p.down[i][j];
      assert.equal(S.interpolate(p, 'up', i, load), up);
      assert.equal(S.next(p, i + 1, up, load), i + 2);
      assert.equal(S.next(p, i + 2, down, load), i + 1);
      for (const g of [i + 1, i + 2]) assert.equal(S.next(p,g,(up + down) / 2,load),g);
      if (j < 4) assert.equal(S.interpolate(p, 'up', i, load + 12.5), (up + p.up[i][j+1]) / 2);
    }
  }
  assert.equal(S.next(p,1,0,0),1);
  assert.equal(S.next(p,1,350,100),2);
  assert.equal(S.next(p,8,350,0),8);
  assert.equal(S.next(p,8,0,0),7);
  for (const args of [[0,0,0],[9,0,0],[1.5,0,0],[1,-1,0],[2,10,101],[8,10,NaN]])
    assert.throws(() => S.next(p,...args));
  assert.throws(() => S.interpolate(p,'other',2,30));
  assert.throws(() => S.interpolate(p,'up',7,30));
});

test('edited profile round-trips both load endpoints for all transitions', () => {
  const profile = S.fresh();
  for (const dir of ['up','down']) {
    for (const row of profile[dir]) {
      row[0] -= 0.5;
      row[4] += 0.125;
    }
  }
  const saved = S.importJSON(JSON.stringify(profile));
  for (let i = 0; i < 7; i++) {
    for (const dir of ['up','down']) {
      assert.equal(S.interpolate(saved, dir, i, 0), profile[dir][i][0]);
      assert.equal(S.interpolate(saved, dir, i, 100), profile[dir][i][4]);
    }
  }
});

test('replay looks backward, expires stale data and never infers shifts across gaps', () => {
  const rows = parseLog([
    'Time,RPM,Gear', '5,2400,2', '5.5,1800,3', '8,1800,5',
    '8.1,1850,', '8.2,2130,4', '8.3,2500,3'
  ].join('\n'));
  assert.equal(sampleAt(rows, -0.001), null);
  assert.equal(sampleAt(rows, 0), rows[0]);
  assert.equal(sampleAt(rows, 0.49), rows[0]);
  assert.equal(sampleAt(rows, 0.5), rows[1]);
  assert.equal(sampleAt(rows, 1), rows[1]);
  assert.equal(sampleAt(rows, 1.001), null);
  assert.equal(sampleAt(rows, 2.999), null);
  assert.equal(sampleAt(rows, 3), rows[2]);
  assert.equal(sampleAt(rows, 3.15).gear, null);
  assert.equal(sampleAt(rows, 4), null);
  assert.deepEqual([...gearChanges(rows)], [1,5]);
});

test('fixture has four upshifts and one downshift, with exact seeks at all sample boundaries', () => {
  const rows = sampleDrive();
  const changes = Array.from(gearChanges(rows), i => [rows[i].t, rows[i-1].gear, rows[i].gear]);
  assert.deepEqual(changes, [[3.3,2,3], [6.3,3,4], [8.3,4,5], [11.3,5,6], [17.3,6,5]]);
  for (let i = 0; i < rows.length; i++) {
    const t = rows[i].t;
    assert.equal(rowIndex(rows, t), i);
    assert.equal(sampleAt(rows, t), rows[i]);
    if (i) assert.equal(sampleAt(rows, (t + rows[i-1].t) / 2), rows[i-1]);
  }
});

test('demo CSV round-trip preserves first and last readings and all gear changes', () => {
  const rows = sampleDrive();
  const csv = ['Time,RPM,Gear,Speed (mph),Boost (psi),Accel Ped. Pos. (%),Oil temp (C),Trans temp (C)',
    ...rows.map(r => [r.t,r.rpm,r.gear,r.speed,r.boost,r.pedal,r.oil,r.trans].join(','))].join('\n');
  const copy = parseLog(csv);
  assert.equal(copy.length, rows.length);
  assert.deepEqual(gearChanges(copy), gearChanges(rows));
  for (const row of [rows[0], rows.at(-1)]) assert.deepEqual(sampleAt(copy, row.t), row);
});

test('estimate converts speed to km/h, respects zero load and requires all inputs', () => {
  const p = S.fresh();
  // At 0% load, the demo 1 to 2 threshold is 15 km/h. 10 mph crosses it.
  const sample = {gear:1, speed:10, pedal:0};
  assert.equal(estimate(p, sample), 2);
  assert.equal(estimate(p, {...sample, pedal:100}), 1);
  assert.equal(estimate(p, {gear:2, speed:0, pedal:0}), 1);
  for (const field of ['gear','speed','pedal'])
    assert.equal(estimate(p, {...sample, [field]:null}), null);
  assert.equal(estimate(p, null), null);
  assert.equal(estimate(p, {...sample, speed:220}), null);
});

function recording(gears) {
  return gears.map((gear,i)=>({gear,t:i/10,speed:20+i,pedal:20,rpm:1800+i,trans:null}));
}

test('baseline separates directions, tags the demo and groups the last old-gear readings',()=>{
  const demo = shiftBaseline(sampleDrive(),true);
  assert.equal(demo.source,'demo');
  assert.equal(demo.kept,5);
  assert.equal(demo.summaries.at(-1).from,6);
  const data = recording([2,2,3,3,2,2,3,3]);
  data[1].trans = 86;
  const r = shiftBaseline(data);
  assert.equal(r.source,'recording');
  assert.equal(r.kept,3);
  assert.equal(r.summaries.length,2);
  assert.deepEqual({...r.summaries[0]}, {from:2,to:3,n:2,pedalMin:20,pedalMax:40,
    minMph:21,maxMph:25,medianMph:23,medianRPM:1803,medianTransC:86,transCount:1});
  assert.equal(r.summaries[1].medianTransC,null);
  assert.equal(r.summaries[1].medianMph,23);
});

test('baseline rejects unsupported changes, sparse readings and gaps without filling them',()=>{
  const testCase = (gears,change,counts) => {
    const data = recording(gears);
    change(data);
    const r = shiftBaseline(data);
    assert.equal(r.kept,0);
    assert.deepEqual({...r.rejected},{gap:0,skip:0,unstable:0,missing:0,...counts});
  };
  testCase([1,1,3,3],()=>{},{skip:1});
  testCase([3,3,2,3,3],()=>{},{unstable:2});
  testCase([3,3,null,4,4],()=>{},{});
  testCase([3,3,4,4],a=>{a[2].t=2;a[3].t=2.1;},{gap:1});
  testCase([3,3,4,4],a=>{a[3].t=1;},{unstable:1});
  for (const k of ['speed','rpm','pedal']) testCase([2,2,3,3],a=>{a[1][k]=null;},{missing:1});
});

test('baseline keeps pedal endpoints separate and never substitutes throttle for pedal',()=>{
  const data = recording([2,2,3,3,2,2,3,3]);
  data[1].pedal = 0;
  data[5].pedal = 100;
  const r = shiftBaseline(data);
  assert.deepEqual(Array.from(r.summaries,s=>s.pedalMin),[0,80,20]);
  const csv = 'Time,RPM,Gear,Speed (mph),Throttle Position (%)\n0,900,1,4,8\n.1,900,1,4,8\n.2,900,2,4,8\n.3,900,2,4,8';
  const noPedal = shiftBaseline(parseLog(csv));
  assert.equal(noPedal.kept,0);
  assert.equal(noPedal.available.pedal,0);
});

test('baseline summary omits metadata and unrelated fields, and cannot load as a schedule',()=>{
  const rows = parseLog('# private-identifier\nTime,RPM,Gear,Speed (km/h),Accel Ped. Pos. (%),Note\n0,1700,1,9,22,private-tag\n.1,1800,1,10,22,private-tag\n.2,1500,2,11,22,private-tag\n.3,1400,2,12,22,private-tag');
  rows[1].secret = 'private-field';
  const r = shiftBaseline(rows);
  assert.equal(r.kept,1);
  close(r.summaries[0].medianMph,10/1.609344);
  const json = JSON.stringify(r);
  assert.doesNotMatch(json,/private|secret|Note/);
  assert.throws(()=>S.importJSON(json));
});
