/* ==========================================================================
   work-pi Portfolio Showcase — 渐进增强交互脚本
   职责：深浅色主题切换、滚动渐现、导航高亮、工程亮点筛选
   无任何外部请求，file:// 离线打开完全可用
   ========================================================================== */
(function () {
  'use strict';

  var root = document.documentElement;
  var STORAGE_KEY = 'work-pi-showcase-theme';

  // 1. 深浅色主题切换（兼容无 localStorage 的受限环境）
  function readSavedTheme() {
    try {
      return window.localStorage.getItem(STORAGE_KEY);
    } catch (_) {
      return null;
    }
  }

  function saveTheme(theme) {
    try {
      window.localStorage.setItem(STORAGE_KEY, theme);
    } catch (_) {
      // 忽略离线或隐私模式存储限制
    }
  }

  function currentTheme() {
    var explicit = root.getAttribute('data-theme');
    if (explicit === 'dark' || explicit === 'light') return explicit;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function updateThemeButton(theme) {
    var btn = document.getElementById('theme-toggle');
    if (!btn) return;
    var icon = btn.querySelector('.theme-icon');
    var label = btn.querySelector('.theme-label');
    if (theme === 'dark') {
      if (icon) icon.textContent = '☀';
      if (label) label.textContent = '浅色';
      btn.setAttribute('aria-label', '切换到浅色模式');
    } else {
      if (icon) icon.textContent = '☾';
      if (label) label.textContent = '深色';
      btn.setAttribute('aria-label', '切换到深色模式');
    }
  }

  var saved = readSavedTheme();
  if (saved === 'dark' || saved === 'light') {
    root.setAttribute('data-theme', saved);
  }
  updateThemeButton(currentTheme());

  var themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      var next = currentTheme() === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      saveTheme(next);
      updateThemeButton(next);
    });
  }

  // 2. 滚动渐现（渐进增强：仅支持 IntersectionObserver 且非减少动效时启用）
  var prefersReduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var reveals = document.querySelectorAll('.reveal');
  if (!prefersReduced && 'IntersectionObserver' in window && reveals.length > 0) {
    root.classList.add('js-ready');
    var observer = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible');
            observer.unobserve(entry.target);
          }
        });
      },
      { rootMargin: '0px 0px -40px 0px', threshold: 0.05 }
    );
    reveals.forEach(function (el) {
      var rect = el.getBoundingClientRect();
      if (rect.top < window.innerHeight * 0.95) {
        el.classList.add('is-visible');
      } else {
        observer.observe(el);
      }
    });
  }

  // 3. 顶部与移动端导航当前章节高亮
  var sections = document.querySelectorAll('section[id]');
  var navAnchors = document.querySelectorAll('.nav-links a[href^="#"], .mobile-subnav a[href^="#"]');
  if ('IntersectionObserver' in window && sections.length > 0 && navAnchors.length > 0) {
    var navObserver = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          var id = entry.target.getAttribute('id');
          navAnchors.forEach(function (a) {
            var match = a.getAttribute('href') === '#' + id;
            a.classList.toggle('active', match);
          });
        });
      },
      { rootMargin: '-25% 0px -60% 0px', threshold: 0 }
    );
    sections.forEach(function (sec) {
      navObserver.observe(sec);
    });
  }

  // 4. 工程难点卡片按主题筛选
  var filterButtons = document.querySelectorAll('.filter-btn[data-filter]');
  var deepCards = document.querySelectorAll('.deep-card[data-topic]');
  if (filterButtons.length > 0 && deepCards.length > 0) {
    filterButtons.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var filter = btn.getAttribute('data-filter');
        filterButtons.forEach(function (b) {
          var isActive = b === btn;
          b.classList.toggle('active', isActive);
          b.setAttribute('aria-pressed', isActive ? 'true' : 'false');
        });
        deepCards.forEach(function (card) {
          var topic = card.getAttribute('data-topic');
          var show = filter === 'all' || topic === filter;
          card.classList.toggle('is-hidden', !show);
        });
      });
    });
  }
})();
