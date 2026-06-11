(() => {
  'use strict';

  const DATA = window.TIMETABLE_DATA;
  const STORAGE_KEY = 'm3CommuteSettings.v2';
  const DEFAULTS = {
    homeStation: 'M3 Parkway',
    workStations: ['Docklands', 'Dublin Connolly', 'Grand Canal Dock'],
    useLocation: true
  };
  const WORK_CHOICES = ['Docklands', 'Dublin Connolly', 'Grand Canal Dock', 'Dublin Pearse', 'Tara Street'];
  const TRANSFER_STATIONS = new Set(['Clonsilla']);
  const MAX_WAIT_AT_CLONSILLA = 45;
  const MAX_RESULTS = 6;

  // Approximate station coordinates for choosing the nearest saved station.
  // They are only used on-device when browser location permission is granted.
  const STATION_COORDS = {
    'M3 Parkway': [53.4330, -6.4680],
    'Dunboyne': [53.4171, -6.4757],
    'Hansfield': [53.3855, -6.4421],
    'Clonsilla': [53.3838, -6.4240],
    'Navan Road Parkway': [53.3776, -6.3469],
    'Ashtown': [53.3754, -6.3317],
    'Broombridge': [53.3725, -6.2987],
    'Docklands': [53.3494, -6.2385],
    'Dublin Connolly': [53.3517, -6.2498],
    'Grand Canal Dock': [53.3396, -6.2377],
    'Dublin Pearse': [53.3433, -6.2483],
    'Tara Street': [53.3470, -6.2542]
  };

  const $ = id => document.getElementById(id);
  const resultsEl = $('results');
  const statusEl = $('routeStatus');
  const searchBtn = $('searchBtn');
  const installBtn = $('installBtn');
  let deferredInstallPrompt = null;

  function escapeHtml(value) {
    return String(value).replace(/[&<>'"]/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', "'":'&#39;', '"':'&quot;'}[c]));
  }

  function loadSettings() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || localStorage.getItem('m3CommuteSettings.v1') || 'null');
      if (!parsed || typeof parsed !== 'object') return {...DEFAULTS};
      const homeStation = DATA.stations.includes(parsed.homeStation) ? parsed.homeStation : DEFAULTS.homeStation;
      const workStations = Array.isArray(parsed.workStations)
        ? parsed.workStations.filter(s => WORK_CHOICES.includes(s) && DATA.stations.includes(s))
        : DEFAULTS.workStations;
      return { homeStation, workStations: workStations.length ? workStations : [...DEFAULTS.workStations], useLocation: true };
    } catch {
      return {...DEFAULTS};
    }
  }

  function currentSettings() {
    return loadSettings();
  }

  function currentDayType(date = new Date()) {
    const day = date.getDay();
    if (day === 0) return 'sunday';
    if (day === 6) return 'saturday';
    return 'weekday';
  }

  function nextDayType(dayType) {
    if (dayType === 'saturday') return 'sunday';
    if (dayType === 'sunday') return 'weekday';
    return 'weekday';
  }

  function nowMinutes() {
    const d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  }

  function minsToText(mins) {
    let daySuffix = '';
    if (mins >= 1440) {
      mins -= 1440;
      daySuffix = ' tomorrow';
    }
    mins = ((mins % 1440) + 1440) % 1440;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}${daySuffix}`;
  }

  function durationText(start, end) {
    const total = Math.max(0, end - start);
    const h = Math.floor(total / 60);
    const m = total % 60;
    if (!h) return `${m} min`;
    return `${h} hr ${m} min`;
  }

  function normaliseService(service) {
    if (service._normalised) return service._normalised;
    let last = -1;
    const stops = service.stops.map(stop => {
      let arr = Number.isFinite(stop.arrMin) ? stop.arrMin : null;
      let dep = Number.isFinite(stop.depMin) ? stop.depMin : null;
      const base = arr ?? dep;
      let shift = 0;
      if (base !== null) {
        while (base + shift < last - 5) shift += 1440;
      }
      if (arr !== null) arr += shift;
      if (dep !== null) dep += shift;
      if (arr !== null && dep !== null && dep < arr) dep += 1440;
      const event = dep ?? arr;
      if (event !== null) last = Math.max(last, event);
      return {...stop, arrAdj: arr, depAdj: dep};
    });
    service._normalised = {...service, stops};
    return service._normalised;
  }

  function boardTime(stops, index) {
    const stop = stops[index];
    if (Number.isFinite(stop.depAdj)) return stop.depAdj;
    if (index < stops.length - 1 && Number.isFinite(stop.arrAdj)) return stop.arrAdj;
    return null;
  }

  function alightTime(stops, index) {
    const stop = stops[index];
    if (Number.isFinite(stop.arrAdj)) return stop.arrAdj;
    if (Number.isFinite(stop.depAdj)) return stop.depAdj;
    return null;
  }

  function serviceLeg(service, from, to, afterMin) {
    const s = normaliseService(service);
    const stops = s.stops;
    for (let i = 0; i < stops.length - 1; i++) {
      if (stops[i].station !== from) continue;
      const depart = boardTime(stops, i);
      if (!Number.isFinite(depart) || depart < afterMin) continue;
      for (let j = i + 1; j < stops.length; j++) {
        if (stops[j].station !== to) continue;
        const arrive = alightTime(stops, j);
        if (Number.isFinite(arrive) && arrive >= depart) {
          return makeLeg(s, from, to, depart, arrive);
        }
      }
    }
    return null;
  }

  function makeLeg(service, from, to, depart, arrive) {
    return {
      serviceId: service.id,
      from,
      to,
      depart,
      arrive,
      page: service.page,
      column: service.column,
      directionLabel: service.directionLabel
    };
  }

  function servicesForDay(dayType) {
    return DATA.services
      .filter(s => s.dayType === dayType)
      .slice()
      .sort((a, b) => (a.page - b.page) || (a.column - b.column));
  }

  function findDirectRoutes(from, to, dayType, startMin) {
    const routes = [];
    for (const service of servicesForDay(dayType)) {
      const leg = serviceLeg(service, from, to, startMin);
      if (leg) routes.push({ legs: [leg], direct: true });
    }
    return routes;
  }

  function findOneChangeRoutes(from, to, dayType, startMin) {
    const routes = [];
    const services = servicesForDay(dayType);
    for (const firstService of services) {
      for (const change of TRANSFER_STATIONS) {
        if (change === from || change === to) continue;
        const firstLeg = serviceLeg(firstService, from, change, startMin);
        if (!firstLeg) continue;
        const sameTrain = serviceLeg(firstService, from, to, startMin);
        if (sameTrain && sameTrain.arrive >= firstLeg.arrive) continue;
        let bestSecondLeg = null;
        for (const secondService of services) {
          if (secondService.id === firstService.id) continue;
          const secondLeg = serviceLeg(secondService, change, to, firstLeg.arrive);
          if (!secondLeg) continue;
          const wait = secondLeg.depart - firstLeg.arrive;
          if (wait < 0 || wait > MAX_WAIT_AT_CLONSILLA) continue;
          if (!bestSecondLeg || secondLeg.depart < bestSecondLeg.depart || (secondLeg.depart === bestSecondLeg.depart && secondLeg.arrive < bestSecondLeg.arrive)) {
            bestSecondLeg = secondLeg;
          }
        }
        if (bestSecondLeg) routes.push({ legs: [firstLeg, bestSecondLeg], direct: false });
      }
    }
    return routes;
  }

  function findRoutesForPair(from, to, dayType, startMin) {
    const routes = findDirectRoutes(from, to, dayType, startMin).concat(findOneChangeRoutes(from, to, dayType, startMin));
    const seen = new Set();
    return routes
      .filter(route => {
        const sig = route.legs.map(l => `${l.serviceId}:${l.from}>${l.to}:${l.depart}-${l.arrive}`).join('|');
        if (seen.has(sig)) return false;
        seen.add(sig);
        return true;
      })
      .sort(compareRoutes);
  }

  function compareRoutes(a, b) {
    const af = a.legs[0], al = a.legs[a.legs.length - 1];
    const bf = b.legs[0], bl = b.legs[b.legs.length - 1];
    return (af.depart - bf.depart) || (al.arrive - bl.arrive) || (a.legs.length - b.legs.length);
  }

  function distanceKm(a, b) {
    const R = 6371;
    const toRad = deg => deg * Math.PI / 180;
    const dLat = toRad(b[0] - a[0]);
    const dLon = toRad(b[1] - a[1]);
    const lat1 = toRad(a[0]);
    const lat2 = toRad(b[0]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function getLocation() {
    return new Promise(resolve => {
      if (!navigator.geolocation || location.protocol === 'file:') return resolve(null);
      navigator.geolocation.getCurrentPosition(
        pos => resolve({ coords: [pos.coords.latitude, pos.coords.longitude] }),
        () => resolve(null),
        { enableHighAccuracy: false, timeout: 3500, maximumAge: 120000 }
      );
    });
  }

  function candidateStations(locationInfo) {
    const settings = currentSettings();
    const unique = [settings.homeStation, ...settings.workStations]
      .filter((station, index, arr) => station && arr.indexOf(station) === index && STATION_COORDS[station]);
    return unique
      .map(station => ({ station, km: distanceKm(locationInfo.coords, STATION_COORDS[station]) }))
      .sort((a, b) => a.km - b.km);
  }

  function directionForOrigin(origin, settings) {
    if (origin === settings.homeStation) {
      return {
        mode: 'leaving',
        title: `${origin} → Dublin`,
        destinations: settings.workStations,
        directionText: `${origin} → Dublin`
      };
    }
    return {
      mode: 'returning',
      title: `${origin} → ${settings.homeStation}`,
      destinations: [settings.homeStation],
      directionText: `Dublin → ${settings.homeStation}`
    };
  }

  function findRoutesFromOrigin(origin, startMin, dayType, locationInfo) {
    const settings = currentSettings();
    const direction = directionForOrigin(origin, settings);
    const all = [];

    for (const to of direction.destinations) {
      if (origin === to) continue;
      const routes = findRoutesForPair(origin, to, dayType, startMin).slice(0, 4);
      for (const route of routes) {
        all.push({ ...route, mode: direction.mode, from: origin, to, dayType, dayOffset: 0, originDistanceKm: distanceKm(locationInfo.coords, STATION_COORDS[origin]), title: direction.title, directionText: direction.directionText });
      }
    }

    if (!all.length && startMin > 900) {
      const tomorrowType = nextDayType(dayType);
      for (const to of direction.destinations) {
        if (origin === to) continue;
        const routes = findRoutesForPair(origin, to, tomorrowType, 0).slice(0, 3);
        for (const route of routes) {
          const shifted = route.legs.map(l => ({...l, depart: l.depart + 1440, arrive: l.arrive + 1440}));
          all.push({ ...route, legs: shifted, mode: direction.mode, from: origin, to, dayType: tomorrowType, dayOffset: 1, originDistanceKm: distanceKm(locationInfo.coords, STATION_COORDS[origin]), title: direction.title, directionText: direction.directionText });
        }
      }
    }

    const seen = new Set();
    return all
      .filter(route => {
        const first = route.legs[0];
        const last = route.legs[route.legs.length - 1];
        const duration = last.arrive - first.depart;
        if (duration > 125) return false;
        const sig = `${route.from}>${route.to}|` + route.legs.map(l => `${l.serviceId}:${l.depart}-${l.arrive}`).join('|');
        if (seen.has(sig)) return false;
        seen.add(sig);
        return true;
      })
      .sort((a, b) => {
        const af = a.legs[0], al = a.legs[a.legs.length - 1];
        const bf = b.legs[0], bl = b.legs[b.legs.length - 1];
        return (af.depart - bf.depart) || (al.arrive - bl.arrive) || (a.legs.length - b.legs.length);
      })
      .slice(0, MAX_RESULTS);
  }

  function findAutoRoutes(startMin, dayType, locationInfo) {
    const candidates = candidateStations(locationInfo);
    for (const candidate of candidates) {
      const routes = findRoutesFromOrigin(candidate.station, startMin, dayType, locationInfo);
      if (routes.length) return { routes, candidate, candidates };
    }
    return { routes: [], candidate: candidates[0] || null, candidates };
  }

  function modeLabel(mode) {
    return mode === 'returning' ? 'Returning home' : 'Leaving home';
  }

  function renderStationStatus(station, km) {
    const stationText = station || 'Location unavailable';
    const distanceText = Number.isFinite(km) ? `${km.toFixed(1)} km away` : 'Unknown';
    statusEl.innerHTML = `Closest station: ${escapeHtml(stationText)}<br>Distance: ${escapeHtml(distanceText)}`;
  }

  async function runAuto() {
    const start = nowMinutes();
    const dayType = currentDayType();
    renderStationStatus('Checking location...', null);
    resultsEl.innerHTML = '<div class="empty">Checking next departures…</div>';
    searchBtn.hidden = true;
    const locationInfo = await getLocation();
    if (!locationInfo) {
      renderLocationFailure(start, dayType);
      return;
    }
    const result = findAutoRoutes(start, dayType, locationInfo);
    renderResults(result.routes, result, start, dayType);
  }

  function renderLocationFailure(startMin, dayType) {
    const reason = location.protocol === 'file:'
      ? 'Location needs HTTPS. Use the GitHub Pages link or the installed app.'
      : 'Location was not available. Allow location permission and try again.';
    renderStationStatus('Location unavailable', null);
    searchBtn.hidden = false;
    resultsEl.innerHTML = `<div class="result-title"><h2>Next departures</h2></div><div class="empty">${escapeHtml(reason)}</div>`;
  }

  function renderResults(routes, autoResult, startMin, dayType) {
    const station = autoResult.candidate?.station || 'nearest saved station';
    renderStationStatus(station, autoResult.candidate?.km);

    if (!routes.length) {
      searchBtn.hidden = false;
      resultsEl.innerHTML = `<div class="result-title"><h2>${escapeHtml(station)}</h2></div><div class="empty">No useful train found after ${escapeHtml(minsToText(startMin))}. Check Irish Rail live information before travelling.</div>`;
      return;
    }

    const title = routes[0].title || `${routes[0].from} → ${routes[0].to}`;
    const mode = routes[0].mode;
    const html = routes.map((route, index) => journeyHtml(route, index)).join('');
    resultsEl.innerHTML = `<div class="result-title"><h2>${escapeHtml(title)}</h2><span class="pill">${escapeHtml(modeLabel(mode))}</span></div>${html}`;
  }

  function journeyHtml(route, index) {
    const first = route.legs[0];
    const last = route.legs[route.legs.length - 1];
    const changes = route.legs.length - 1;
    const badges = [
      changes === 0 ? '<span class="pill good">Direct</span>' : '<span class="pill warn">Change at Clonsilla</span>',
      `<span class="pill">${escapeHtml(route.to)}</span>`,
      `<span class="pill">Arrive ${escapeHtml(minsToText(last.arrive))}</span>`,
      `<span class="pill">${escapeHtml(durationText(first.depart, last.arrive))}</span>`
    ];
    if (route.dayOffset) badges.push('<span class="pill warn">Tomorrow</span>');

    const legs = route.legs.map((leg, i) => {
      const change = i === 0 ? '' : `<div class="change">Change at ${escapeHtml(leg.from)}. Wait ${escapeHtml(durationText(route.legs[i - 1].arrive, leg.depart))}. Check station screens.</div>`;
      return `${change}<div class="leg"><strong>${escapeHtml(minsToText(leg.depart))} ${escapeHtml(leg.from)} → ${escapeHtml(minsToText(leg.arrive))} ${escapeHtml(leg.to)}</strong><span>${escapeHtml(route.directionText)}</span></div>`;
    }).join('');

    return `<article class="journey"><div class="summary">${badges.join('')}</div><h3 style="margin:0 0 6px;font-size:1rem">Option ${index + 1}</h3>${legs}</article>`;
  }

  function init() {
    searchBtn.addEventListener('click', runAuto);

    window.addEventListener('beforeinstallprompt', event => {
      event.preventDefault();
      deferredInstallPrompt = event;
      installBtn.hidden = false;
    });
    installBtn.addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      installBtn.hidden = true;
    });

    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }

    runAuto();
  }

  init();
})();
