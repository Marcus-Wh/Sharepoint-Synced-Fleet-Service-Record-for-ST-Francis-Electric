// Headless smoke test — boots the real renderer in Electron (no preload, so
// all electronAPI calls fall back to their guards) and exercises the app's
// core behaviors: both tabs render, the CHP 108 prints on ONE landscape page,
// tracker due logic, defect auto-capture from both forms, and the unit file.
// Run with: npx electron test/smoke.js
'use strict';
const { app, BrowserWindow } = require('electron');
const path = require('path');

const INDEX = path.join(__dirname, '..', 'index.html').replace(/\\/g, '/');

app.whenReady().then(async () => {
  let fails = 0;
  try {
    const w = new BrowserWindow({ show: false, width: 1280, height: 1000 });
    await w.loadURL('file:///' + INDEX);

    const results = await w.webContents.executeJavaScript(`(async () => {
      const out = [];
      const assert = (name, cond) => out.push((cond ? 'PASS ' : 'FAIL ') + name);
      const iso = d => d.toISOString().slice(0, 10);
      const daysAgo = n => { const d = new Date(); d.setDate(d.getDate() - n); return iso(d); };

      // ── Service record tab boots ──
      assert('equipment DB loaded', equipmentDB.length > 100);
      assert('date defaulted', !!document.getElementById('date').value);

      // ── BIT tab ──
      showTab('bit');
      assert('BIT truck grid has 40 rows', document.querySelectorAll('#bit-table tbody tr').length === 40);
      assert('BIT cells offer N/A', document.querySelector('#bit-table tbody select').innerHTML.includes('N/A'));
      setBitType('trailer');
      assert('BIT trailer grid has 21 rows', document.querySelectorAll('#bit-table tbody tr').length === 21);
      setBitType('truck');

      // ── Tracker due logic (dates computed relative to today) ──
      mileageData['99999'] = [{ date: daysAgo(1), in: '', out: '124000', tech: 'T' }];
      let s = trackerStatus({ unit: '99999 TEST', name: 'Oil', intervalDays: '90', lastDate: daysAgo(200), intervalMiles: '', lastMiles: '' });
      assert('tracker 200 days ago @ 90-day interval → over', s.level === 'over');
      s = trackerStatus({ unit: '99999 TEST', name: 'Oil', intervalDays: '365', lastDate: iso(new Date()), intervalMiles: '', lastMiles: '' });
      assert('tracker done today @ 365 days → ok', s.level === 'ok');
      s = trackerStatus({ unit: '99999 TEST', name: 'Oil', intervalDays: '', lastDate: '', intervalMiles: '3000', lastMiles: '120000' });
      assert('tracker 1000 mi past → over', s.level === 'over');
      s = trackerStatus({ unit: '99999 TEST', name: 'Oil', intervalDays: '', lastDate: '', intervalMiles: '5000', lastMiles: '120000' });
      assert('tracker 1000 mi left → ok', s.level === 'ok');

      // ── Fleet badges ──
      trackersData = [{ id: 't1', unit: '99999 TEST', name: 'Oil', intervalDays: '90', lastDate: daysAgo(200), intervalMiles: '', lastMiles: '' }];
      defectsData = [{ id: 'd1', unit: '99999 TEST', status: 'open', item: 'Horn', date: daysAgo(1) }];
      refreshFleetBadges();
      assert('fleet badge counts overdue + open', document.getElementById('fleet-badge').textContent === '2');

      // ── Auto BIT trackers derived from CHP 108 sheets ──
      const sigsOn = d => { const s = []; for (let i = 0; i < 12; i++) s.push({ n: '', d: '' }); s[0].d = d; return s; };
      bitDB = {
        '77701|2025|truck':  { sigs: sigsOn(daysAgo(300)) },   // older year, same unit
        '77701|2026|truck':  { sigs: sigsOn(daysAgo(100)) },   // latest signature wins
        '77702|2026|truck':  { sigs: sigsOn(daysAgo(10)) },
        '77703|2026|trailer':{ sigs: sigsOn('') },             // sheet started, never signed
        '77704|2026|truck':  { sigs: sigsOn(daysAgo(5)) }      // has a manual tracker below
      };
      assert('bitLastSigned takes the latest date across years', bitLastSigned('77701') === daysAgo(100));
      let auto = autoBitTrackers();
      const byUnit = c => auto.find(t => t.unit === c);
      assert('auto BIT tracker uses a 90-day interval', byUnit('77701').intervalDays === 90);
      assert('BIT signed 100 days ago → over', trackerStatus(byUnit('77701')).level === 'over');
      assert('BIT signed 10 days ago → ok', trackerStatus(byUnit('77702')).level === 'ok');
      assert('unsigned BIT sheet → no due data', trackerStatus(byUnit('77703')).level === 'none');

      // A tech's own BIT tracker for a unit suppresses the derived one
      trackersData.push({ id: 't2', unit: '77704', name: 'BIT inspection', intervalDays: '90', lastDate: daysAgo(5), intervalMiles: '', lastMiles: '' });
      auto = autoBitTrackers();
      assert('manual BIT tracker suppresses the auto one', !auto.some(t => t.unit === '77704'));
      assert('auto trackers still cover the other units', auto.length === 3);

      // Overdue BIT units must reach the toolbar badge without opening the tab
      refreshFleetBadges();
      assert('overdue BIT counts toward the fleet badge', document.getElementById('fleet-badge').textContent === '3');

      byId('trk-search').value = '';
      renderTrackers();
      const trk = document.getElementById('trackers-content').innerHTML;
      assert('auto rows offer Open Sheet, not Del', /data-trk-sheet="77701"/.test(trk) && !/data-trk-del="bit:77701"/.test(trk));
      assert('unsigned sheet explains itself', /no signed inspection date yet/.test(trk));

      bitDB = {};
      trackersData = trackersData.filter(t => t.id === 't1');

      // ── Defect auto-capture: service form ──
      const sel = document.querySelector('#sr-wrap .check-item select');
      sel.value = 'Leaking';
      assert('service capture flags Leaking', collectServiceDefects().some(f => f.desc === 'Leaking'));
      sel.value = 'OK';
      assert('service capture ignores clean form', collectServiceDefects().length === 0);

      // ── Defect auto-capture: BIT form (with dedup) ──
      document.getElementById('bit-c0-i29').value = 'DEF';
      document.getElementById('bit-c3-i29').value = 'DEF';
      const bd = collectBitDefects();
      assert('BIT capture dedupes same item across columns', bd.length === 1);
      const n1 = await logDefects('99999 TEST', 'BIT', bd, 'T');
      const n2 = await logDefects('99999 TEST', 'BIT', bd, 'T');
      assert('logDefects skips already-open duplicates', n1 === 1 && n2 === 0);

      // ── Unit file ──
      historyData = [{ date: daysAgo(1), equipment: '99999 TEST', job: 'J1', technician: 'T', status: 'Ready for Service', notes: '', path: '' }];
      ufBitDB = { '99999|2026|truck': { cols: [{ m: '123', v: { 1: 'OK' } }], updated: '' } };
      ufRecords = [{ month: '2026-07', file: daysAgo(1) + '_99999-BIT-CHP108.pdf', path: 'x' }];
      document.getElementById('uf-unit').value = '99999';
      renderUnitFile();
      const uf = document.getElementById('unitfile-content').innerHTML;
      assert('unit file aggregates defects/trackers/history/BIT/PDFs',
        /Horn/.test(uf) && /Oil/.test(uf) && /J1/.test(uf) && /1 of 12/.test(uf) && /BIT-CHP108/.test(uf));

      // ── Management dashboard ──
      const thisMonth = iso(new Date()).slice(0, 7);
      bitDB = {
        '88801|2026|truck': { sigs: sigsOn(daysAgo(120)) },  // overdue
        '88802|2026|truck': { sigs: sigsOn(daysAgo(5)) }     // fine
      };
      trackersData = [{ id: 'p1', unit: '88803', name: 'Oil change', intervalDays: '90', lastDate: daysAgo(200), intervalMiles: '', lastMiles: '' }];
      defectsData = [
        { id: 'a1', unit: '88801', status: 'open', item: 'Brakes', date: daysAgo(2) },
        { id: 'a2', unit: '88801', status: 'open', item: 'Lights', date: daysAgo(15) },
        { id: 'a3', unit: '88802', status: 'open', item: 'Horn',   date: daysAgo(60) },
        { id: 'a4', unit: '88802', status: 'resolved', item: 'Old', date: daysAgo(90) }
      ];
      historyData = [
        { date: thisMonth + '-01', equipment: '88801', technician: 'Dana', status: 'Ready for Service' },
        { date: thisMonth + '-02', equipment: '88802', technician: 'Dana', status: 'Ready for Service' },
        { date: thisMonth + '-03', equipment: '88803', technician: '',     savedBy: 'jsmith', status: 'Ready for Service' },
        { date: '2020-01-01',      equipment: '88801', technician: 'Old',  status: 'Ready for Service' }
      ];
      const ds = dashStats();
      assert('dashboard counts overdue BIT', ds.bitOver === 1 && ds.bitOk === 1 && ds.bitTotal === 2);
      assert('dashboard separates PM from BIT trackers', ds.pmOver === 1);
      assert('dashboard counts only open defects', ds.openDefects === 3);
      assert('dashboard ages defects into buckets',
        ds.buckets.map(b => b.n).join(',') === '1,1,1');
      assert('dashboard counts records for this month only', ds.monthRecords === 3);
      assert('dashboard groups throughput by technician', ds.byTech['Dana'] === 2);
      assert('dashboard falls back to the saved-by account when unsigned', ds.byTech['jsmith'] === 1);

      // The dashboard is a PIN-gated tab, not a modal. With no preload in the
      // smoke harness requirePin short-circuits to granted, so this exercises
      // the tab wiring; the gate itself is covered by the admin integration run.
      assert('dashboard tab starts locked and hidden',
        dashUnlocked === false && document.getElementById('dash-wrap').hidden === true);
      openDashboardTab();
      assert('unlocking switches to the dashboard tab',
        activeTab === 'dash' && document.getElementById('dash-wrap').hidden === false);
      assert('the other tabs are hidden while on the dashboard',
        document.getElementById('sr-wrap').hidden === true &&
        document.getElementById('bit-wrap').hidden === true);
      assert('the dashboard tab is marked active',
        document.getElementById('tab-dash').classList.contains('active') &&
        !document.getElementById('tab-sr').classList.contains('active'));
      assert('the padlock drops once unlocked',
        !/128274|\u{1F512}/u.test(document.getElementById('tab-dash').innerHTML));

      renderDashboard();
      const dash = document.getElementById('dash-content').innerHTML;
      assert('dashboard renders BIT compliance rows', /88801/.test(dash) && /OVERDUE/.test(dash));
      assert('dashboard renders every section',
        /BIT Compliance/.test(dash) && /Open Defects by Age/.test(dash) && /by Technician/.test(dash));
      assert('dashboard bars stay within the track',
        !/width:\s*(\d{3,})%/.test(dash));
      assert('live indicator is stamped', /Live/.test(document.getElementById('dash-live').innerHTML));

      bitDB = {};
      showTab('bit');   // back off the dashboard before the print check

      // ── Prepare BIT print view for the page-count check ──
      document.getElementById('bit-mil-0').value = '123456';
      for (let i = 1; i <= 40; i++) { const el = document.getElementById('bit-c0-i' + i); if (el && !el.value) el.value = 'OK'; }
      document.getElementById('bit-rep-date-0').value = daysAgo(0);
      document.getElementById('bit-rep-note-0').value = 'Smoke test entry.';
      preparePrintView();
      return out;
    })()`);
    results.forEach(r => console.log(r));
    fails += results.filter(r => r.startsWith('FAIL')).length;

    // ── CHP 108 must print on ONE landscape page ──
    const pdf = await w.webContents.printToPDF({
      printBackground: true, pageSize: 'Letter', landscape: true,
      marginsType: 0, headerFooterEnabled: false
    });
    const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
    if (pages === 1) console.log('PASS CHP 108 prints on 1 landscape page');
    else { console.log('FAIL CHP 108 prints on ' + pages + ' pages (expected 1)'); fails++; }
  } catch (e) {
    console.error('TEST ERROR: ' + (e && e.message));
    fails++;
  }
  console.log(fails ? fails + ' FAILURE(S)' : 'ALL PASS');
  process.exitCode = fails ? 1 : 0;
  app.quit();
});
