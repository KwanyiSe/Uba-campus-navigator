function initUnimapMap() {
  if (window.__unimapMapCleanup) return;
  const root = document.getElementById('unimap-map-app');
  if (!root) return;
  const activityTarget = document.getElementById('activityList');
  if (!window.L) {
    if (activityTarget) activityTarget.innerHTML = '<div class="activity-card"><div class="activity-main"><div class="activity-title">Map library unavailable</div><div class="activity-sub">Please refresh the page. If this continues, check your internet connection or browser content blockers.</div></div></div>';
    console.error('UNIMAP: Leaflet did not load from either configured CDN.');
    return;
  }
  const apiUrl = root.dataset.apiUrl;
  const routeUrl = root.dataset.routeUrl;
  const activityUrl = root.dataset.activityUrl || '';
  const shortName = root.dataset.university || '';
  const mapStateKey = `unimap:map-state:${shortName.toLowerCase() || 'default'}`;
  let savedMapState = null;
  try { savedMapState = JSON.parse(sessionStorage.getItem(mapStateKey) || 'null'); } catch { savedMapState = null; }
  const fetchPublicJsonCached = async (url, key, ttlMs = 120000) => {
    let cached = null;
    try { cached = JSON.parse(sessionStorage.getItem(key) || 'null'); } catch (_) {}
    const fresh = cached && Array.isArray(cached.data) && (Date.now() - cached.savedAt) < ttlMs;
    const request = async () => {
      const response = await fetch(url, { credentials: 'same-origin' });
      if (!response.ok) throw new Error(`Request failed (${response.status})`);
      const data = await response.json();
      if (Array.isArray(data)) {
        try { sessionStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), data })); } catch (_) {}
      }
      return data;
    };
    if (fresh) {
      // Return immediately for a fast revisit and refresh the cache for next time.
      request().catch(() => {});
      return cached.data;
    }
    try { return await request(); }
    catch (error) {
      // Brief offline fallback for public map data only; never used for user or attendance data.
      if (cached && Array.isArray(cached.data) && Date.now() - cached.savedAt < 15 * 60 * 1000) return cached.data;
      throw error;
    }
  };
  const saveMapState = () => {
    try {
      const center = map.getCenter();
      sessionStorage.setItem(mapStateKey, JSON.stringify({
        lat: center.lat, lng: center.lng, zoom: map.getZoom(),
        category: document.querySelector('.category-chip.active')?.dataset.category || 'all',
        search: document.getElementById('buildingSearch')?.value || ''
      }));
    } catch { /* Storage may be disabled; the map remains usable. */ }
  };
  let boundary = [];
  try { boundary = JSON.parse(root.dataset.boundary || '[]'); } catch { boundary = []; }

  const map = L.map('map', {
    zoomControl:false, attributionControl:false, minZoom:15, maxZoom:19,
    zoomSnap:.5, bounceAtZoomLimits:false, maxBoundsViscosity:1.0
  });
  window.__unimapMapCleanup = () => {
    try { saveMapState(); } catch (_) {}
    try { map.remove(); } catch (_) {}
    window.__unimapMapCleanup = null;
  };
  map.createPane('campusMask');
  map.getPane('campusMask').style.zIndex = 350;
  map.getPane('campusMask').classList.add('campus-mask-pane');

  // Google satellite imagery. The map itself is capped at zoom 19 so users
  // cannot zoom into levels beyond the configured campus detail limit.
  const satellite = L.tileLayer('https://{s}.google.com/vt/lyrs=s&x={x}&y={y}&z={z}', {
    maxZoom:20,minZoom:15,
    subdomains:['mt0','mt1','mt2','mt3'],
    detectRetina:false,keepBuffer:8,
    updateWhenIdle:true,updateWhenZooming:false,
    attribution:'&copy; Google'
  });
  let satelliteTileErrors = 0;
  satellite.on('tileerror', () => {
    satelliteTileErrors += 1;
    if (satelliteTileErrors >= 3 && baseMode === 'satellite' && map.hasLayer(satellite)) {
      map.removeLayer(satellite);
      darkTiles.addTo(map);
      baseMode = 'dark';
      const notice = document.getElementById('mapToast');
      if (notice) {
        notice.textContent = 'Google satellite imagery unavailable; showing the standard map.';
        notice.style.display = 'block';
        window.setTimeout(() => { notice.style.display = 'none'; }, 3000);
      }
    }
  });
  const darkTiles = L.tileLayer('https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    maxZoom:20,minZoom:1,attribution:'&copy; OpenStreetMap contributors &copy; CARTO'
  });
  satellite.addTo(map);

  let baseMode='satellite', boundaryLayer=null, boundaryMask=null;
  const cluster = (typeof L.markerClusterGroup === 'function')
    ? L.markerClusterGroup({showCoverageOnHover:false,maxClusterRadius:42,disableClusteringAtZoom:19})
    : L.layerGroup();
  const visibleLayer=L.layerGroup();
  let buildings=[], userMarker=null, accuracyCircle=null, lastHeading=0;
  let routeStart=null, routeEnd=null, routeLine=null, selectedBuilding=null;
  const $=id=>document.getElementById(id);
  const safe=v=>String(v??'').replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[m]));
  const toast=msg=>{const el=$('mapToast');el.textContent=msg;el.style.display='block';clearTimeout(el._t);el._t=setTimeout(()=>el.style.display='none',1900)};

  const categoryInfo=category=>{
    const c=(category||'').toLowerCase();
    if(c.includes('lab')) return {key:'labs',color:'yellow',icon:'lab',label:'Lab'};
    if(c.includes('hostel')||c.includes('dorm')) return {key:'hostels',color:'red',icon:'hostel',label:'Hostel'};
    if(c.includes('hall')||c.includes('lecture')||c.includes('theatre')) return {key:'halls',color:'purple',icon:'book',label:'Hall'};
    if(c.includes('sport')) return {key:'sports',color:'green',icon:'trophy',label:'Sports'};
    return {key:'buildings',color:'blue',icon:'building',label:'Building'};
  };
  const iconSvg=type=>{
    const paths={
      building:'<path d="M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16M4 21h16M8 7h4M8 11h4M8 15h4"/>',
      lab:'<path d="M9 3h6M10 3v6l-5.5 9.5A2 2 0 0 0 6.2 21h11.6a2 2 0 0 0 1.7-2.5L14 9V3"/><path d="M8 15h8"/>',
      hostel:'<path d="M4 21V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v16M4 10h16M8 7h.01M12 7h.01M16 7h.01M8 14h3v3H8zM14 14h3v3h-3z"/>',
      book:'<path d="M4 5a3 3 0 0 1 3-2h12v17H7a3 3 0 0 0-3 3V5Z"/><path d="M4 20a3 3 0 0 1 3-3h12"/>',
      trophy:'<path d="M8 4h8v5a4 4 0 0 1-8 0V4Z"/><path d="M8 6H5a3 3 0 0 0 3 3M16 6h3a3 3 0 0 1-3 3M12 13v4M8 20h8"/>'
    };
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${paths[type]||paths.building}</svg>`;
  };
  const markerIcon=b=>{const c=categoryInfo(b.category);return L.divIcon({className:'',html:`<div class="marker-pin marker-${c.color}">${iconSvg(c.icon)}</div>`,iconSize:[30,30],iconAnchor:[15,30]})};

  if(boundary.length){
    boundaryLayer=L.polygon(boundary,{className:'campus-boundary-line',color:'#1677ff',weight:2,opacity:.72,fillColor:'#1677ff',fillOpacity:.045,dashArray:'7 7'}).addTo(map);
    const campusBounds=boundaryLayer.getBounds();
    // The boundary is a visual campus boundary, not a navigation/search restriction.
    // Do not set Leaflet maxBounds here: buildings used for testing (and future
    // off-campus destinations) must remain searchable and reachable on the map.
    map.setMinZoom(Math.max(15, Math.min(18, map.getBoundsZoom(campusBounds, false))));
    map.fitBounds(campusBounds,{padding:[42,110]});
    const outer=[[89.9,-179.9],[89.9,179.9],[-89.9,179.9],[-89.9,-179.9]];
    boundaryMask=L.polygon([outer,boundary.slice().reverse()],{pane:'campusMask',stroke:false,fillColor:'#02070c',fillOpacity:.58,fillRule:'evenodd',interactive:false}).addTo(map);
    boundaryMask.bringToBack();
    boundaryLayer.bringToFront();
  }else map.setView([5.96,10.16],17);

  // Restore the previous map viewport after the default campus framing.
  if (savedMapState && Number.isFinite(savedMapState.lat) && Number.isFinite(savedMapState.lng) && Number.isFinite(savedMapState.zoom)) {
    map.setView([savedMapState.lat, savedMapState.lng], savedMapState.zoom, { animate: false });
  }
  map.on('moveend zoomend', saveMapState);
  window.addEventListener('pagehide', saveMapState);
  window.addEventListener('pageshow', () => { setTimeout(() => map.invalidateSize({ pan: false }), 0); });

  function openPlace(b){
    selectedBuilding=b;
    const info=categoryInfo(b.category);
    $('placeName').textContent=b.name||'Campus place';
    $('placeCategory').textContent=info.label+(b.description?` · ${b.description}`:'');
    const badges=[];
    if(b.floor) badges.push(`Floor ${safe(b.floor)}`);
    if(b.capacity) badges.push(`Capacity ${safe(b.capacity)}`);
    if(b.opening_hours) badges.push(safe(b.opening_hours));
    if(!badges.length) badges.push(info.label);
    $('placeBadges').innerHTML=badges.map(x=>`<span class="place-badge">${x}</span>`).join('');
    const statusMap={available:['Available','green'],in_use:['In Use','red'],limited:['Limited','yellow'],closed:['Closed','red']};
    const st=statusMap[b.status]||statusMap.available;
    $('placeStatus').innerHTML=`<span class="status-dot ${st[1]}"></span> ${st[0]}`;
    $('placeClass').innerHTML='<strong>—</strong><small>No current activity</small>';
    const photo=b.photo_url||b.photo||'';
    const photoEl=$('placePhoto');
    photoEl.style.backgroundImage=photo?`url("${safe(photo)}")`:'';
    photoEl.classList.toggle('has-photo',!!photo);
    $('placeSheet').classList.add('open');
    $('placeSheet').setAttribute('aria-hidden','false');
    $('placeSheet').scrollTop=0;
  }
  function closePlace(){$('placeSheet').classList.remove('open');$('placeSheet').setAttribute('aria-hidden','true');selectedBuilding=null}
  $('placeClose').onclick=closePlace;
  $('placeViewMap').onclick=()=>{if(selectedBuilding){map.flyTo([selectedBuilding.latitude,selectedBuilding.longitude],getBuildingFocusZoom(),{duration:.65});closePlace()}};
  $('placeDirections').onclick=()=>{if(selectedBuilding)window.unimapNavigate(selectedBuilding.latitude,selectedBuilding.longitude)};
  $('placeShare').onclick=()=>{if(!selectedBuilding)return;const text=`${selectedBuilding.name} — UNIMAP`;if(navigator.share)navigator.share({title:selectedBuilding.name,text}).catch(()=>{});else{navigator.clipboard?.writeText(text);toast('Place copied to clipboard')}};
  $('placeSave').onclick=()=>toast('Save will be connected to your profile');

  function renderVisibleMarkers(filter){
    const wanted=buildings.filter(b=>filter==='all'||b._category.key===filter);
    if(map.hasLayer(cluster)) map.removeLayer(cluster);
    if(map.hasLayer(visibleLayer)) map.removeLayer(visibleLayer);
    cluster.clearLayers(); visibleLayer.clearLayers();
    if(filter==='all'){
      wanted.forEach(b=>cluster.addLayer(b.marker)); map.addLayer(cluster);
    }else{
      // Filtered categories always show every matching marker individually.
      wanted.forEach(b=>visibleLayer.addLayer(b.marker)); map.addLayer(visibleLayer);
    }
  }

  fetchPublicJsonCached(`${apiUrl}?university=${encodeURIComponent(shortName)}`, `unimap:public-buildings:${shortName.toLowerCase() || 'default'}`)
    .then(data=>{
      buildings=data.map(b=>({...b,_category:categoryInfo(b.category)}));
      buildings.forEach(b=>{const m=L.marker([b.latitude,b.longitude],{icon:markerIcon(b)});m.on('click',()=>openPlace(b));b.marker=m;cluster.addLayer(m)});
      const initialCategory = savedMapState?.category || 'all';
      document.querySelectorAll('.category-chip').forEach(button => button.classList.toggle('active', button.dataset.category === initialCategory));
      if (input && savedMapState?.search) input.value = savedMapState.search;
      renderVisibleMarkers(initialCategory);
      if (input && input.value.trim()) renderResults(input.value.trim().toLowerCase());
      updateActivity();
      loadRealActivities();
    }).catch(error=>{
      console.error('UNIMAP: building API request failed:', error);
      toast('Could not load campus places');
      const target=$('activityList');
      if(target) target.innerHTML='<div class="activity-card"><div class="activity-main"><div class="activity-title">Campus places could not load</div><div class="activity-sub">Check your connection and refresh. Your account and saved data have not been changed.</div></div></div>';
    });

  function showActivityItems(items){
    const target=$('activityList'); target.innerHTML='';
    if(!items.length){
      target.innerHTML='<div class="activity-card"><div class="activity-main"><div class="activity-title">Nothing happening right now</div><div class="activity-sub">Campus activity will appear here.</div></div></div>';return;
    }
    items.slice(0,2).forEach((item,index)=>{
      const b=item.building_id?buildings.find(x=>String(x.id)===String(item.building_id)):null;
      const title=item.title||`Explore ${b?.name||'campus'}`;
      const sub=item.description||[b?.name,item.activity_type].filter(Boolean).join(' · ')||'Campus activity';
      target.insertAdjacentHTML('beforeend',`<button class="activity-card activity-${index+1}" data-building="${b?b.id:''}" style="width:100%;text-align:left;color:inherit"><div class="activity-icon ${index===0?'green':''}">${iconSvg(index===0?'book':'building')}</div><div class="activity-main"><div class="activity-title">${safe(title)}</div><div class="activity-sub">${safe(sub)}</div></div><span class="activity-status">● Active</span><span class="activity-chevron">›</span></button>`);
    });
    target.querySelectorAll('[data-building]').forEach(el=>el.onclick=()=>{const b=buildings.find(x=>String(x.id)===el.dataset.building);if(b){map.flyTo([b.latitude,b.longitude],19,{duration:.6});openPlace(b)}});
  }
  function updateActivity(){
    // Fallback while the academic/activity API has no records yet.
    showActivityItems(buildings.slice(0,2).map((b,i)=>({title:i===0?`Explore ${b.name}`:`Discover ${b.name}`,description:`${b.category||'Campus place'} · Tap to view`,building_id:b.id,activity_type:'place'})));
  }
  async function loadRealActivities(){
    if(!activityUrl)return;
    try{const data=await fetchPublicJsonCached(`${activityUrl}?university=${encodeURIComponent(shortName)}`, `unimap:public-activities:${shortName.toLowerCase() || 'default'}`, 60000);if(Array.isArray(data)&&data.length)showActivityItems(data);}catch{/* fallback stays visible */}
  }

  const input=$('buildingSearch'),results=$('searchResults');
  let buildingFocusSequence=0;
  function getBuildingFocusZoom(){
    const size=map.getSize();
    const width=Math.max(1,size.x);
    const height=Math.max(1,size.y);
    let preferred=19;
    if(width<420 || height<560) preferred=17;
    else if(width<700 || height<760) preferred=18;
    const max=typeof map.getMaxZoom==='function' ? map.getMaxZoom() : 19;
    const min=typeof map.getMinZoom==='function' ? map.getMinZoom() : 1;
    return Math.max(min,Math.min(preferred,max,19));
  }

  function focusBuilding(b){
    if(!b || !Number.isFinite(Number(b.latitude)) || !Number.isFinite(Number(b.longitude))) return;
    results.style.display='none';
    input.value=b.name||'';
    document.querySelectorAll('.category-chip').forEach(x=>x.classList.remove('active'));
    const allChip=document.querySelector('.category-chip[data-category="all"]');
    if(allChip) allChip.classList.add('active');
    renderVisibleMarkers('all');

    const destination=L.latLng(Number(b.latitude),Number(b.longitude));
    const zoom=getBuildingFocusZoom();
    const focusToken=++buildingFocusSequence;
    let opened=false;
    const revealAndOpen=()=>{
      if(opened || focusToken!==buildingFocusSequence) return;
      opened=true;
      map.invalidateSize({pan:false});
      if(cluster && typeof cluster.zoomToShowLayer==='function' && cluster.hasLayer(b.marker)){
        cluster.zoomToShowLayer(b.marker,()=>{if(focusToken===buildingFocusSequence)openPlace(b)});
        // Defensive fallback for plugin/browser combinations that fail to call back.
        window.setTimeout(()=>{if(focusToken===buildingFocusSequence && selectedBuilding!==b)openPlace(b)},900);
      }else{
        openPlace(b);
      }
    };

    map.whenReady(()=>{
      map.flyTo(destination,zoom,{duration:.7});
      map.once('moveend',revealAndOpen);
      // A short fallback also covers searches when the map was already at that point.
      window.setTimeout(revealAndOpen,850);
    });
  }
  function renderResults(q){
    if(!q){results.style.display='none';return}
    const found=buildings.filter(b=>(b.name||'').toLowerCase().includes(q)||(b.category||'').toLowerCase().includes(q)).slice(0,7);
    results.innerHTML=found.map(b=>`<div class="search-result" data-id="${b.id}"><div class="result-icon">${iconSvg(b._category.icon)}</div><div><div>${safe(b.name)}</div><div class="result-meta">${safe(b.category||'Building')}</div></div></div>`).join('');
    results.style.display=found.length?'block':'none';
    results.querySelectorAll('.search-result').forEach(el=>el.onclick=()=>{const b=buildings.find(x=>String(x.id)===el.dataset.id);if(b)focusBuilding(b)});
  }
  input.addEventListener('input',()=>{renderResults(input.value.trim().toLowerCase());saveMapState()});
  input.addEventListener('keydown',e=>{if(e.key==='Enter'){const q=input.value.trim().toLowerCase();const b=buildings.find(x=>(x.name||'').toLowerCase()===q)||buildings.find(x=>(x.name||'').toLowerCase().includes(q));if(b)focusBuilding(b);else toast('Place not found')}});
  document.addEventListener('click',e=>{if(!e.target.closest('.map-search-row'))results.style.display='none'});
  document.querySelectorAll('.category-chip').forEach(btn=>btn.addEventListener('click',()=>{document.querySelectorAll('.category-chip').forEach(x=>x.classList.remove('active'));btn.classList.add('active');renderVisibleMarkers(btn.dataset.category);saveMapState()}));

  let compassStarted=false;
  let compassStarting=null;
  let compassHasHeading=false;
  let relativeAlphaReference=null;
  let relativeHeadingReference=0;
  let targetHeading=null;
  let headingAnimationFrame=null;
  let headingFrameTime=0;
  let lastSensorHeading=null;
  let lastOrientationEventAt=0;
  let compassUnavailableNotified=false;
  let hasAbsoluteHeading=false;
  let lastGpsHeadingAt=0;
  let gpsWatchId=null;

  function normalizeHeading(value){return ((value%360)+360)%360;}

  function setHeading(value,source='sensor'){
    if(typeof value!=='number'||!Number.isFinite(value))return;
    const heading=normalizeHeading(value);
    if(lastSensorHeading!==null){
      const delta=((heading-lastSensorHeading+540)%360)-180;
      if(Math.abs(delta)<0.35)return;
    }
    lastSensorHeading=heading;
    targetHeading=heading;
    compassHasHeading=true;
    if(headingAnimationFrame===null){headingFrameTime=0;headingAnimationFrame=requestAnimationFrame(renderHeadingFrame);}
    const button=$('compassBtn');
    if(button){button.classList.add('compass-active');button.setAttribute('aria-pressed','true');button.title=source==='gps'?'Direction estimated from GPS movement':'Compass active';}
  }

  function renderHeadingFrame(timestamp){
    if(targetHeading===null){headingAnimationFrame=null;return;}
    const elapsed=headingFrameTime?Math.min(timestamp-headingFrameTime,50):16.7;
    headingFrameTime=timestamp;
    const delta=((targetHeading-lastHeading+540)%360)-180;
    if(Math.abs(delta)<0.4)lastHeading=targetHeading;
    else lastHeading=normalizeHeading(lastHeading+delta*(1-Math.exp(-elapsed/85)));
    const shown=normalizeHeading(lastHeading);
    const needle=document.querySelector('.compass-orb .needle');
    if(needle)needle.style.transform=`translateX(-50%) rotate(${-shown}deg)`;
    // Apply the direction directly to the live Leaflet marker element. This avoids
    // relying on a document-wide selector that can miss a recreated marker.
    const markerElement=userMarker&&userMarker.getElement();
    const arrow=markerElement&&markerElement.querySelector('.user-heading');
    if(arrow)arrow.style.transform=`translateX(-50%) rotate(${shown}deg)`;
    const markerRoot=markerElement&&markerElement.querySelector('.user-location');
    if(markerRoot)markerRoot.dataset.heading=String(Math.round(shown));
    if(Math.abs(((targetHeading-lastHeading+540)%360)-180)>0.4)headingAnimationFrame=requestAnimationFrame(renderHeadingFrame);
    else{lastHeading=targetHeading;headingFrameTime=0;headingAnimationFrame=null;}
  }

  function getScreenAngle(){
    const a=window.screen&&window.screen.orientation&&window.screen.orientation.angle;
    if(typeof a==='number'&&Number.isFinite(a))return a;
    return typeof window.orientation==='number'?window.orientation:0;
  }

  function orientation(event){
    const now=performance.now();
    if(event.type==='deviceorientation'&&now-lastOrientationEventAt<12)return;
    lastOrientationEventAt=now;
    let heading=null,source='sensor';
    // iOS Safari exposes its calibrated magnetic-north heading through the
    // WebKit-prefixed property on `deviceorientation`. A value of -1 means
    // that the compass cannot currently provide a valid heading.
    if(typeof event.webkitCompassHeading==='number'&&Number.isFinite(event.webkitCompassHeading)&&event.webkitCompassHeading>=0){
      heading=event.webkitCompassHeading+getScreenAngle();
      hasAbsoluteHeading=true;
    }else if(typeof event.alpha==='number'&&Number.isFinite(event.alpha)){
      // Absolute alpha is north-referenced. Relative alpha is still useful for
      // rotating the arrow as the handset turns, but is not a calibrated compass.
      if(event.absolute===true){heading=360-event.alpha+getScreenAngle();hasAbsoluteHeading=true;}
      else if(!hasAbsoluteHeading){
        if(relativeAlphaReference===null){relativeAlphaReference=event.alpha;relativeHeadingReference=lastHeading;}
        heading=relativeHeadingReference+(relativeAlphaReference-event.alpha)+getScreenAngle();
        source='relative';
      }
    }
    if(heading!==null)setHeading(heading,source);
  }

  async function startCompass(){
    if(compassStarted)return true;
    if(compassStarting)return compassStarting;
    compassStarting=(async()=>{
      if(!('DeviceOrientationEvent'in window)){toast('This device/browser does not expose a compass sensor.');return false;}
      if(typeof DeviceOrientationEvent.requestPermission==='function'){
        try{
          // iOS Safari exposes requestPermission() with no arguments. Call it
          // directly from the user gesture; passing an argument is not part
          // of the WebKit API and does not request a separate absolute mode.
          const permission=await DeviceOrientationEvent.requestPermission();
          if(permission!=='granted'){
            toast('Compass permission was not granted. Allow Motion & Orientation Access in Safari settings, then tap the compass again.');
            return false;
          }
        }catch(error){
          console.warn('UNIMAP compass permission error:',error);
          toast('Could not access the iPhone compass. Tap the compass button and allow Motion & Orientation access.');
          return false;
        }
      }
      // iOS Safari delivers webkitCompassHeading on `deviceorientation`;
      // Android browsers commonly deliver absolute heading on the other event.
      window.addEventListener('deviceorientationabsolute',orientation,true);
      window.addEventListener('deviceorientation',orientation,true);
      compassStarted=true;
      window.setTimeout(()=>{if(!compassHasHeading&&!compassUnavailableNotified){compassUnavailableNotified=true;toast('No compass sensor reading received. Try the compass button or check device support.');}},4500);
      return true;
    })();
    try{return await compassStarting;}finally{compassStarting=null;}
  }

  // iOS only allows the permission prompt from a completed tap (click/touchend),
  // not from touchstart/pointerdown, so ask on the first real tap.
  function handleFirstCompassGesture(){
    window.removeEventListener('click',handleFirstCompassGesture,true);
    startCompass();
  }
  window.addEventListener('click',handleFirstCompassGesture,true);

  function locate(){
    startCompass();
    map.locate({
      setView:false,
      watch:true,
      enableHighAccuracy:true,
      maximumAge:3000,
      timeout:15000
    });
  }

  map.on('locationfound',e=>{
    if(!userMarker){
      userMarker=L.marker(e.latlng,{interactive:false,icon:L.divIcon({className:'',html:'<div class="user-location"><div class="user-heading"></div></div>',iconSize:[18,18],iconAnchor:[9,9]})}).addTo(map);
      accuracyCircle=L.circle(e.latlng,{radius:Math.max(e.accuracy,25),color:'#4d9aff',fillColor:'#4d9aff',fillOpacity:.12,weight:1,interactive:false}).addTo(map);
      // A compass reading may arrive before the GPS marker is created.
      const initialArrow=userMarker.getElement()?.querySelector('.user-heading');
      if(initialArrow)initialArrow.style.transform=`translateX(-50%) rotate(${normalizeHeading(lastHeading)}deg)`;
    }else{userMarker.setLatLng(e.latlng);accuracyCircle.setLatLng(e.latlng);accuracyCircle.setRadius(Math.max(e.accuracy,25));}
    // GPS course is only a fallback while moving; never overwrite a live
    // compass reading with noisy stationary GPS heading.
    if(typeof e.heading==='number'&&Number.isFinite(e.heading)&&e.heading>=0&&typeof e.speed==='number'&&e.speed>0.8&&Date.now()-lastGpsHeadingAt>1200){
      lastGpsHeadingAt=Date.now();
      if(!compassHasHeading)setHeading(e.heading,'gps');
    }
    if(navigationActive&&routeEnd){
      const moved=routeStart?map.distance(routeStart,e.latlng):Infinity;
      if(moved>30&&Date.now()-lastRerouteAt>18000){routeStart=e.latlng;buildRoute(true);}
    }
  });
  map.on('locationerror',()=>toast('Location unavailable. Check GPS permissions.'));
  $('locateBtn').onclick=()=>{
    locate();
    if(userMarker) map.flyTo(userMarker.getLatLng(),18,{duration:.8});
    else toast('Finding your location…');
  };
  $('compassBtn').onclick=async()=>{
    const ok=await startCompass();
    if(!ok)return;
    toast('Compass listening for device direction…');
    window.setTimeout(()=>{if(!compassHasHeading)toast('No compass reading. Open in Safari and allow Motion & Orientation.');},2000);
  };
  $('layersBtn').onclick=()=>{if(baseMode==='satellite'){map.removeLayer(satellite);darkTiles.addTo(map);baseMode='dark';toast('Dark map enabled')}else{map.removeLayer(darkTiles);satellite.addTo(map);baseMode='satellite';toast('Satellite map enabled')}};

  let navigationActive=false;
  let lastRerouteAt=0;
  let routeRequestInFlight=false;
  let navigationWatchId=null;

  window.unimapSetStart=(lat,lng)=>{routeStart=L.latLng(lat,lng);toast('Start location set');};
  window.unimapSetEnd=(lat,lng)=>{routeEnd=L.latLng(lat,lng);toast('Destination set');if(routeStart)buildRoute();};

  function getCurrentPosition(){
    return new Promise((resolve,reject)=>{
      if(!navigator.geolocation){reject(new Error('This browser does not support location.'));return;}
      navigator.geolocation.getCurrentPosition(resolve,reject,{enableHighAccuracy:true,maximumAge:5000,timeout:20000});
    });
  }

  window.unimapNavigate=async(lat,lng)=>{
    routeEnd=L.latLng(Number(lat),Number(lng));
    if(!Number.isFinite(routeEnd.lat)||!Number.isFinite(routeEnd.lng)){toast('Invalid destination.');return;}
    closePlace();
    startCompass();
    toast('Getting your current location…');
    try{
      const position=await getCurrentPosition();
      routeStart=L.latLng(position.coords.latitude,position.coords.longitude);
      if(!userMarker){map.fire('locationfound',{latlng:routeStart,accuracy:position.coords.accuracy||25,heading:position.coords.heading,speed:position.coords.speed});}
      if(navigationWatchId!==null)navigator.geolocation.clearWatch(navigationWatchId);
      navigationWatchId=navigator.geolocation.watchPosition(pos=>{
        const here=L.latLng(pos.coords.latitude,pos.coords.longitude);
        if(userMarker){userMarker.setLatLng(here);if(accuracyCircle){accuracyCircle.setLatLng(here);accuracyCircle.setRadius(Math.max(pos.coords.accuracy||25,25));}}
        if(typeof pos.coords.heading==='number'&&pos.coords.heading>=0&&typeof pos.coords.speed==='number'&&pos.coords.speed>0.8&&!compassHasHeading)setHeading(pos.coords.heading,'gps');
        if(navigationActive&&routeEnd&&routeStart&&map.distance(routeStart,here)>30&&Date.now()-lastRerouteAt>18000){routeStart=here;buildRoute(true);}
      },err=>console.warn('UNIMAP navigation GPS watch:',err),{enableHighAccuracy:true,maximumAge:2000,timeout:20000});
      await buildRoute();
    }catch(error){console.warn('UNIMAP navigation location error:',error);toast(error.code===1?'Location permission is required for directions.':'Could not get your location. Try again outdoors.');}
  };

  async function buildRoute(silent=false){
    if(!routeStart||!routeEnd||routeRequestInFlight)return;
    routeRequestInFlight=true;
    const requestedStart=routeStart;
    const requestedEnd=routeEnd;
    try{
      const params=new URLSearchParams({start:`${requestedStart.lat},${requestedStart.lng}`,end:`${requestedEnd.lat},${requestedEnd.lng}`});
      const response=await fetch(`${routeUrl}?${params.toString()}`,{headers:{'Accept':'application/json'},credentials:'same-origin'});
      let data={};try{data=await response.json();}catch{}
      if(!response.ok)throw new Error(data.error||`Routing service returned HTTP ${response.status}.`);
      if(!Array.isArray(data.coordinates)||data.coordinates.length<2)throw new Error('The routing service returned an invalid route.');
      const coords=data.coordinates.map(c=>[Number(c[1]),Number(c[0])]);
      if(coords.some(c=>!Number.isFinite(c[0])||!Number.isFinite(c[1])))throw new Error('The route contains invalid coordinates.');
      if(routeLine)map.removeLayer(routeLine);
      routeLine=L.polyline(coords,{color:'#1677ff',weight:6,opacity:.92,lineCap:'round',lineJoin:'round'}).addTo(map);
      navigationActive=true;
      lastRerouteAt=Date.now();
      map.fitBounds(routeLine.getBounds(),{padding:[80,100]});
      $('routeCard').style.display='block';
      if($('stopNavigation'))$('stopNavigation').style.display='block';
      $('routeDistance').textContent=Number(data.distance)>=1000?(Number(data.distance)/1000).toFixed(2)+' km':Math.round(Number(data.distance))+' m';
      $('routeDuration').textContent=data.duration||'—';
      if(!silent)toast('Walking route ready. Follow the blue line.');
    }catch(error){console.error('UNIMAP route error:',error);if(!silent)toast(error.message||'Route could not be created.');}
    finally{routeRequestInFlight=false;}
  }

  function stopNavigation(){
    navigationActive=false;
    routeStart=null;routeEnd=null;
    if(navigationWatchId!==null){navigator.geolocation.clearWatch(navigationWatchId);navigationWatchId=null;}
    map.stopLocate();
    if(routeLine){map.removeLayer(routeLine);routeLine=null;}
    $('routeCard').style.display='none';
    if($('stopNavigation'))$('stopNavigation').style.display='none';
    toast('Navigation stopped');
  }
  $('routeClose').onclick=stopNavigation;
  if($('stopNavigation'))$('stopNavigation').onclick=stopNavigation;

  // Bottom dock: default = one item, collapsed = grabber + nav only, expanded = two items.
  const dock=$('bottomDock'), grab=$('sheetGrabber'), sheet=$('campusSheet');
  let dragging=false,startY=0,lastY=0,dragMoved=false;
  const setDockState=state=>{
    dock.classList.remove('collapsed','expanded');
    if(state==='collapsed') dock.classList.add('collapsed');
    if(state==='expanded') dock.classList.add('expanded');
    dock.dataset.state=state;
  };
  setDockState('default');

  const beginDrag=e=>{
    if(e.pointerType==='mouse' && e.button!==0)return;
    if(e.target.closest('.unimap-bottom-nav, .sheet-link'))return;
    dragging=true; dragMoved=false; startY=e.clientY; lastY=startY;
    dock.classList.add('dragging');
    if(e.currentTarget.setPointerCapture){try{e.currentTarget.setPointerCapture(e.pointerId)}catch{}}
  };
  const moveDrag=e=>{
    if(!dragging)return;
    lastY=e.clientY;
    if(Math.abs(lastY-startY)>8)dragMoved=true;
    if(dragMoved)e.preventDefault();
  };
  const endDrag=()=>{
    if(!dragging)return;
    dragging=false; dock.classList.remove('dragging');
    const dy=lastY-startY;
    if(dy < -35) setDockState('expanded');
    else if(dy > 35) setDockState('collapsed');
  };
  sheet.addEventListener('pointerdown',beginDrag);
  grab.addEventListener('pointerdown',beginDrag);
  window.addEventListener('pointermove',moveDrag,{passive:false});
  window.addEventListener('pointerup',endDrag);
  window.addEventListener('pointercancel',endDrag);
  grab.addEventListener('click',()=>{
    if(dock.classList.contains('collapsed'))setDockState('default');
    else if(dock.classList.contains('expanded'))setDockState('default');
    else setDockState('expanded');
  });

  let deferredInstall=null;
  window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();deferredInstall=e;});
  window.addEventListener('appinstalled',()=>{deferredInstall=null;toast('UNIMAP installed successfully');});
  const downloadBtn=$('downloadBtn');
  if(downloadBtn)downloadBtn.onclick=async()=>{
    if(window.matchMedia('(display-mode: standalone)').matches){toast('UNIMAP is already installed');return;}
    if(deferredInstall){
      deferredInstall.prompt();
      try{await deferredInstall.userChoice}catch{}
      deferredInstall=null;
      return;
    }
    // beforeinstallprompt is not exposed on every browser until the PWA is eligible.
    // Keep the control useful by opening the browser's installation help instead of doing nothing.
    toast('UNIMAP install is not available yet — use your browser install option');
  };

  const splash=$('unimapSplash');
  if(splash){setTimeout(()=>splash.classList.add('hide'),1550);setTimeout(()=>splash.remove(),2050)}
  setTimeout(locate,700);window.addEventListener('resize',()=>map.invalidateSize({animate:false}));
 }

if (!window.__unimapMapLifecycleBound) {
  window.__unimapMapLifecycleBound = true;
  document.addEventListener('turbo:before-cache', () => {
    if (window.__unimapMapCleanup) window.__unimapMapCleanup();
  });
  document.addEventListener('turbo:load', () => {
    if (document.getElementById('unimap-map-app') && !window.__unimapMapCleanup) initUnimapMap();
  });
  if (!window.Turbo) initUnimapMap();
}
