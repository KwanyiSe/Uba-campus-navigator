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

  function normalizeHeading(value){
    return ((value % 360) + 360) % 360;
  }

  function setHeading(value, source='sensor'){
    if(typeof value!=='number' || !Number.isFinite(value)) return;
    const heading=normalizeHeading(value);

    // Ignore duplicate readings and tiny sensor noise, but preserve real turns.
    if(lastSensorHeading!==null){
      const delta=((heading-lastSensorHeading+540)%360)-180;
      if(Math.abs(delta)<0.2) return;
    }

    lastSensorHeading=heading;
    targetHeading=heading;
    compassHasHeading=true;

    if(headingAnimationFrame===null){
      headingFrameTime=0;
      headingAnimationFrame=requestAnimationFrame(renderHeadingFrame);
    }

    const button=$('compassBtn');
    if(button){
      button.classList.add('compass-active');
      button.setAttribute('aria-pressed','true');
      button.title=source==='gps'
        ? 'Compass direction estimated from movement'
        : 'Compass active';
    }
  }

  // The compass needle points to north, so it turns opposite to the phone.
  // The blue user-direction marker points where the top of the phone faces.
  function renderHeadingFrame(timestamp){
    if(targetHeading===null){headingAnimationFrame=null;return;}

    const elapsed=headingFrameTime ? Math.min(timestamp-headingFrameTime,50) : 16.7;
    headingFrameTime=timestamp;
    const delta=((targetHeading-lastHeading+540)%360)-180;

    if(Math.abs(delta)<0.35){
      lastHeading=targetHeading;
    }else{
      const blend=1-Math.exp(-elapsed/95);
      lastHeading=normalizeHeading(lastHeading+delta*blend);
    }

    const shownHeading=normalizeHeading(lastHeading);
    const needle=document.querySelector('.compass-orb .needle');
    if(needle) needle.style.transform=`translateX(-50%) rotate(${-shownHeading}deg)`;

    const userHeading=document.querySelector('.user-heading');
    if(userHeading) userHeading.style.transform=`translateX(-50%) rotate(${shownHeading}deg)`;

    const markerRoot=document.querySelector('.user-location');
    if(markerRoot) markerRoot.dataset.heading=String(Math.round(shownHeading));

    if(Math.abs(((targetHeading-lastHeading+540)%360)-180)>0.35){
      headingAnimationFrame=requestAnimationFrame(renderHeadingFrame);
    }else{
      lastHeading=targetHeading;
      headingFrameTime=0;
      headingAnimationFrame=null;
    }
  }

  function getScreenAngle(){
    const angle=window.screen?.orientation?.angle;
    if(typeof angle==='number' && Number.isFinite(angle)) return angle;
    const legacy=window.orientation;
    return typeof legacy==='number' ? legacy : 0;
  }

  function orientation(event){
    const now=performance.now();
    if(now-lastOrientationEventAt<8 && event.type==='deviceorientation') return;
    lastOrientationEventAt=now;

    let heading=null;
    let source='sensor';

    // iOS Safari supplies a calibrated heading directly.
    if(typeof event.webkitCompassHeading==='number' &&
       Number.isFinite(event.webkitCompassHeading)){
      heading=event.webkitCompassHeading;
    }else if(typeof event.alpha==='number' && Number.isFinite(event.alpha)){
      if(event.absolute===true){
        // Absolute alpha is referenced to the earth's coordinate frame.
        heading=360-event.alpha+getScreenAngle();
        relativeAlphaReference=null;
      }else{
        // Relative alpha is not north-calibrated, but its changes still track
        // how the handset turns. Use it to rotate the marker when no absolute
        // heading is exposed by the browser.
        if(relativeAlphaReference===null){
          relativeAlphaReference=event.alpha;
          relativeHeadingReference=lastHeading;
        }
        heading=relativeHeadingReference+(relativeAlphaReference-event.alpha)+getScreenAngle();
        source='relative';
      }
    }

    if(heading!==null) setHeading(heading,source);
  }

  async function startCompass(){
    if(compassStarted) return true;
    if(compassStarting) return compassStarting;

    compassStarting=(async()=>{
      if(!('DeviceOrientationEvent' in window)){
        toast('This browser does not provide a device compass.');
        return false;
      }

      if(typeof DeviceOrientationEvent.requestPermission==='function'){
        try{
          const permission=await DeviceOrientationEvent.requestPermission();
          if(permission!=='granted'){
            toast('Allow motion and orientation access to use the compass.');
            return false;
          }
        }catch(error){
          console.warn('UNIMAP compass permission error:',error);
          toast('Could not access compass sensors. Check browser permissions.');
          return false;
        }
      }

      window.addEventListener('deviceorientationabsolute',orientation,true);
      window.addEventListener('deviceorientation',orientation,true);
      compassStarted=true;

      window.setTimeout(()=>{
        if(!compassHasHeading && !compassUnavailableNotified){
          compassUnavailableNotified=true;
          toast('No compass reading yet. Check device sensor support and permissions.');
        }
      },3000);
      return true;
    })();

    try{return await compassStarting;}
    finally{compassStarting=null;}
  }

  // Permission prompts must be initiated by a deliberate user action.
  // Ask for motion/orientation access on the first deliberate screen touch.
  // The permission request is invoked from the gesture handler for iOS Safari.
  let firstCompassGestureHandled=false;
  function handleFirstCompassGesture(){
    if(firstCompassGestureHandled) return;
    firstCompassGestureHandled=true;
    startCompass();
  }
  window.addEventListener('pointerdown',handleFirstCompassGesture,{once:true,capture:true});
  window.addEventListener('touchstart',handleFirstCompassGesture,{once:true,capture:true,passive:true});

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
      userMarker=L.marker(e.latlng,{
        interactive:false,
        icon:L.divIcon({
          className:'',
          html:'<div class="user-location"><div class="user-heading"></div></div>',
          iconSize:[18,18],
          iconAnchor:[9,9]
        })
      }).addTo(map);
      accuracyCircle=L.circle(e.latlng,{
        radius:Math.max(e.accuracy,25),
        color:'#4d9aff',
        fillColor:'#4d9aff',
        fillOpacity:.12,
        weight:1,
        interactive:false
      }).addTo(map);
    }else{
      userMarker.setLatLng(e.latlng);
      accuracyCircle.setLatLng(e.latlng);
      accuracyCircle.setRadius(Math.max(e.accuracy,25));
    }

    // GPS course is a useful fallback while the user is moving. It is not
    // used while stationary because GPS cannot determine a reliable heading.
    if(typeof e.heading==='number' && Number.isFinite(e.heading) &&
       e.heading>=0 && (typeof e.speed!=='number' || e.speed>0.8)){
      setHeading(e.heading,'gps');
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
    if(ok) toast('Compass listening for device direction…');
  };
  $('layersBtn').onclick=()=>{if(baseMode==='satellite'){map.removeLayer(satellite);darkTiles.addTo(map);baseMode='dark';toast('Dark map enabled')}else{map.removeLayer(darkTiles);satellite.addTo(map);baseMode='satellite';toast('Satellite map enabled')}};

  window.unimapSetStart=(lat,lng)=>{routeStart=L.latLng(lat,lng);toast('Start location set')};
  window.unimapSetEnd=(lat,lng)=>{routeEnd=L.latLng(lat,lng);toast('Destination set');if(!routeStart&&userMarker)routeStart=userMarker.getLatLng();if(routeStart)buildRoute()};
  window.unimapNavigate=(lat,lng)=>{routeEnd=L.latLng(lat,lng);closePlace();if(!routeStart&&userMarker)routeStart=userMarker.getLatLng();if(!routeStart){locate();toast('Getting your location…');setTimeout(()=>{if(userMarker){routeStart=userMarker.getLatLng();buildRoute()}},1800);return}buildRoute()};
  async function buildRoute(){if(!routeStart||!routeEnd)return;navigationActive=true;try{const r=await fetch(`${routeUrl}?start=${routeStart.lat},${routeStart.lng}&end=${routeEnd.lat},${routeEnd.lng}`);if(!r.ok)throw new Error();const d=await r.json();const coords=d.coordinates.map(c=>[c[1],c[0]]);if(routeLine)map.removeLayer(routeLine);routeLine=L.polyline(coords,{color:'#1677ff',weight:6,opacity:.9}).addTo(map);map.fitBounds(routeLine.getBounds(),{padding:[80,80]});$('routeCard').style.display='block';if($('stopNavigation'))$('stopNavigation').style.display='block';$('routeDistance').textContent=Math.round(d.distance)+' m';$('routeDuration').textContent=d.duration}catch{toast('Route could not be created')}}
  $('routeClose').onclick=()=>{if(routeLine)map.removeLayer(routeLine);routeLine=null;routeStart=null;routeEnd=null;navigationActive=false;map.stopLocate();$('routeCard').style.display='none'};
  let navigationActive=false;
  function stopNavigation(){navigationActive=false;map.stopLocate();routeStart=null;routeEnd=null;if(routeLine){map.removeLayer(routeLine);routeLine=null;}$('routeCard').style.display='none';toast('Navigation stopped');}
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
