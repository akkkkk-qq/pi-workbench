  const slides = Array.from(document.querySelectorAll('.slide'));
  const total = slides.length;
  let idx = 0;
  const cur = document.getElementById('cur');
  const prog = document.getElementById('progress');
  const prevBtn = document.getElementById('prev');
  const nextBtn = document.getElementById('next');
  const fsBtn = document.getElementById('fs');
  const hint = document.getElementById('hint');
  document.getElementById('total').textContent = String(total);
  const pad = n => String(n).padStart(2,'0');

  function show(n){
    n = Math.max(0, Math.min(total-1, n));
    slides[idx].classList.remove('active');
    idx = n;
    void slides[idx].offsetWidth;
    slides[idx].classList.add('active');
    cur.textContent = pad(idx+1);
    prog.style.width = (idx/(total-1)*100) + '%';
    prevBtn.disabled = idx === 0;
    nextBtn.disabled = idx === total-1;
    slides[idx].scrollTop = 0;
    clearChat();
    if(slides[idx].querySelector('#chatBody')) animateChat(slides[idx]);
  }

  let chatTimers = [];
  function clearChat(){ chatTimers.forEach(clearTimeout); chatTimers = []; }
  function animateChat(slide){
    const body = slide.querySelector('#chatBody'); if(!body) return;
    const you = body.querySelector('.msg.you');
    const think = body.querySelector('.msg.thinking');
    const bot = body.querySelector('.msg.bot');
    const botxt = body.querySelector('.botxt');
    const cur2 = body.querySelector('.tcur');
    const full = bot.getAttribute('data-text') || '';
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    you.classList.add('hidden'); think.classList.remove('show'); bot.classList.add('hidden');
    botxt.textContent = ''; cur2.classList.remove('done');
    if(reduce){ you.classList.remove('hidden'); bot.classList.remove('hidden'); botxt.textContent = full; cur2.classList.add('done'); return; }
    chatTimers.push(setTimeout(()=> you.classList.remove('hidden'), 350));
    chatTimers.push(setTimeout(()=> think.classList.add('show'), 1000));
    chatTimers.push(setTimeout(()=>{
      think.classList.remove('show');
      bot.classList.remove('hidden');
      let i = 0;
      const type = ()=>{
        botxt.textContent = full.slice(0, i);
        if(i < full.length){ i++; chatTimers.push(setTimeout(type, 45)); }
        else { cur2.classList.add('done'); }
      };
      type();
    }, 2200));
  }
  const nextSlide = () => { if(idx < total-1) show(idx+1); };
  const prevSlide = () => { if(idx > 0) show(idx-1); };
  function toggleFs(){
    if(!document.fullscreenElement) document.documentElement.requestFullscreen?.();
    else document.exitFullscreen?.();
  }

  nextBtn.addEventListener('click', nextSlide);
  prevBtn.addEventListener('click', prevSlide);
  fsBtn.addEventListener('click', toggleFs);
  document.addEventListener('keydown', e => {
    if(['ArrowRight','PageDown',' '].includes(e.key)){ e.preventDefault(); nextSlide(); }
    else if(['ArrowLeft','PageUp'].includes(e.key)){ e.preventDefault(); prevSlide(); }
    else if(e.key==='Home') show(0);
    else if(e.key==='End') show(total-1);
    else if(e.key==='f' || e.key==='F'){ toggleFs(); }
  });
  let tx=0, ty=0;
  document.addEventListener('touchstart', e=>{ tx=e.touches[0].clientX; ty=e.touches[0].clientY; }, {passive:true});
  document.addEventListener('touchend', e=>{
    const dx=e.changedTouches[0].clientX-tx, dy=e.changedTouches[0].clientY-ty;
    if(Math.abs(dx)>50 && Math.abs(dx)>Math.abs(dy)){ dx<0 ? nextSlide() : prevSlide(); }
  }, {passive:true});
  setTimeout(()=>hint.classList.add('gone'), 4600);
  show(0);