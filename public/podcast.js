/* 博客号播客播放器（/podcast 专用，public/podcast.js）：全站持久底部播放条 + 续播记忆 + 锁屏控制。
 *
 * 服务端渲染的列表条目（.pd-ep）已带 data-id / data-audio / data-title / data-cover / data-episode /
 * data-duration；无 JS 时列表里每个 .pd-native <audio controls> 仍可直接播放。本脚本接管后：
 *  - .pd 加 is-enhanced：隐藏原生 audio、显示「播放」按钮（PODCAST_CSS 对应规则）
 *  - body 末尾挂 .pd-player 固定播放条：播放/暂停、±15 秒、进度条拖动（/images/* 已支持 Range 206）、
 *    倍速循环 1 / 1.25 / 1.5 / 1.75 / 2、下一集、关闭
 *  - 每集进度存 localStorage（xw-podcast-pos-<id>，单位秒），再次进页/重新播放自动续播；
 *    上次听的那一集（xw-podcast-last）进页时直接回填到播放条（暂停态，可一键继续）
 *  - navigator.mediaSession：锁屏 / 通知栏显示单集标题、节目名、封面，支持播放暂停 / 前后跳 / 下一集
 *  - 复制订阅地址按钮（/podcast.xml）
 * 纯 ES5 + var 风格（与 public/site.js 一致，无构建链）；所有 dom 文本走 textContent，不拼 innerHTML 外部文本。
 */
(function () {
  'use strict'

  var root = document.querySelector('[data-pd-root]')
  if (!root) return
  var pd = root.classList && root.classList.contains('pd') ? root : root.querySelector('.pd')
  if (!pd) return
  pd.classList.add('is-enhanced')

  /* ---------------- localStorage 安全读写（隐私模式/扩展下访问会抛） ---------------- */
  function lsGet(k) {
    try {
      return window.localStorage.getItem(k)
    } catch (e) {
      return null
    }
  }
  function lsSet(k, v) {
    try {
      window.localStorage.setItem(k, v)
    } catch (e) {
      /* 记不住就降级为不续播 */
    }
  }
  function lsDel(k) {
    try {
      window.localStorage.removeItem(k)
    } catch (e) {
      /* ignore */
    }
  }

  var POS_PREFIX = 'xw-podcast-pos-'
  var LAST_KEY = 'xw-podcast-last'
  var RATE_KEY = 'xw-podcast-rate'
  var RATES = [1, 1.25, 1.5, 1.75, 2]
  var SKIP_SECONDS = 15

  /* ---------------- DOM 数据：单集列表 + 节目信息 ---------------- */
  var epNodes = Array.prototype.slice.call(pd.querySelectorAll('[data-pd-ep]'))
  var episodes = epNodes.map(function (el) {
    return {
      id: el.getAttribute('data-id') || '',
      audio: el.getAttribute('data-audio') || '',
      title: el.getAttribute('data-title') || '',
      cover: el.getAttribute('data-cover') || '',
      episode: Number(el.getAttribute('data-episode')) || 0,
      duration: Number(el.getAttribute('data-duration')) || 0,
      date: el.getAttribute('data-date') || '',
      el: el,
      label: el.querySelector('[data-pd-play-label]'),
    }
  })
  var program = {
    title: root.getAttribute('data-pd-title') || '播客',
    author: root.getAttribute('data-pd-author') || '',
    cover: root.getAttribute('data-pd-cover') || '',
  }
  function indexOfId(id) {
    for (var i = 0; i < episodes.length; i++) if (episodes[i].id === String(id)) return i
    return -1
  }
  function epNoText(n) {
    return n > 0 ? 'EP.' + (n < 10 ? '0' + n : String(n)) : ''
  }
  function fmtTime(sec) {
    var s = Math.floor(Number(sec) || 0)
    if (s < 0) s = 0
    var h = Math.floor(s / 3600)
    var m = Math.floor((s % 3600) / 60)
    var ss = s % 60
    function p(n) {
      return n < 10 ? '0' + n : String(n)
    }
    return h > 0 ? h + ':' + p(m) + ':' + p(ss) : m + ':' + p(ss)
  }
  function absUrl(u) {
    if (!u) return ''
    try {
      return new URL(u, location.href).href
    } catch (e) {
      return u
    }
  }
  function savedPos(id) {
    var n = parseFloat(lsGet(POS_PREFIX + id))
    return isFinite(n) && n > 0 ? Math.floor(n) : 0
  }

  /* ---------------- 播放条 DOM ---------------- */
  var player = document.createElement('div')
  player.className = 'pd-player'
  if (document.querySelector('.mn-wrap')) player.className += ' pd-player-mn'
  player.setAttribute('hidden', '')
  player.setAttribute('role', 'region')
  player.setAttribute('aria-label', '播客播放器')
  var playSvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>'
  var pauseSvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>'
  player.innerHTML =
    '<div class="pd-player-in">' +
    '<div class="pd-player-art"></div>' +
    '<div class="pd-player-body">' +
    '<div class="pd-player-head">' +
    '<div class="pd-player-meta"><span class="pd-player-title"></span><span class="pd-player-sub"></span></div>' +
    '<button type="button" class="pd-player-close" aria-label="关闭播放器">×</button>' +
    '</div>' +
    '<div class="pd-player-ctl">' +
    '<button type="button" class="pd-player-toggle" aria-label="播放">' + playSvg + '</button>' +
    '<button type="button" class="pd-player-skip" data-skip="-' + SKIP_SECONDS + '" aria-label="后退 ' + SKIP_SECONDS + ' 秒">‹ 15s</button>' +
    '<span class="pd-player-time">0:00</span>' +
    '<input type="range" class="pd-player-seek" min="0" max="1000" step="1" value="0" aria-label="播放进度">' +
    '<span class="pd-player-dur">0:00</span>' +
    '<button type="button" class="pd-player-skip" data-skip="' + SKIP_SECONDS + '" aria-label="前进 ' + SKIP_SECONDS + ' 秒">15s ›</button>' +
    '<button type="button" class="pd-player-rate" aria-label="播放速度">1.0x</button>' +
    '<button type="button" class="pd-player-next" aria-label="下一集">下一集</button>' +
    '</div>' +
    '</div>' +
    '</div>'
  document.body.appendChild(player)

  var elArt = player.querySelector('.pd-player-art')
  var elTitle = player.querySelector('.pd-player-title')
  var elSub = player.querySelector('.pd-player-sub')
  var elToggle = player.querySelector('.pd-player-toggle')
  var elTime = player.querySelector('.pd-player-time')
  var elDur = player.querySelector('.pd-player-dur')
  var elSeek = player.querySelector('.pd-player-seek')
  var elRate = player.querySelector('.pd-player-rate')
  var elNext = player.querySelector('.pd-player-next')
  var elClose = player.querySelector('.pd-player-close')

  var audio = new Audio()
  audio.preload = 'metadata'
  var current = -1 // 当前单集在 episodes 的索引（-1 = 没有选中）
  var resumeAt = 0 // 刚切集后待恢复的秒数（loadedmetadata 时写入 currentTime）
  var seeking = false
  var lastSave = 0
  var rateIndex = 0

  var savedRate = parseFloat(lsGet(RATE_KEY))
  for (var ri = 0; ri < RATES.length; ri++) {
    if (Math.abs(RATES[ri] - savedRate) < 0.001) {
      rateIndex = ri
      break
    }
  }
  function applyRate() {
    var r = RATES[rateIndex]
    audio.playbackRate = r
    elRate.textContent = (r === 2 ? '2.0' : String(r)) + 'x'
  }
  applyRate()

  /* ---------------- 播放量 / 独立听众上报（2026-12） ----------------
   * 音频真正开播（playing）时 POST /api/public/podcast/:id/play（带 localStorage 匿名 vid），
   * 同一次页面浏览同一集只报一次（暂停/续播/拖进度不重复累加）；接口回传实时计数后
   * 就地回填 [data-pd-plays] / [data-pd-listeners]（页边缓存最多 30 分钟的旧数字不影响本人看到最新）。 */
  function fmtStat(n) {
    var v = Math.floor(Number(n) || 0)
    if (v < 0) v = 0
    if (v < 10000) return String(v)
    return (v / 10000).toFixed(1).replace(/\.0$/, '') + ' 万'
  }
  function visitorId() {
    var vid = lsGet('xw-vid')
    if (!vid) {
      vid = Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
      lsSet('xw-vid', vid)
    }
    return vid
  }
  var reportedPlay = {}
  function updateStats(id, d) {
    if (!d) return
    for (var i = 0; i < episodes.length; i++) {
      if (episodes[i].id !== String(id)) continue
      var el = episodes[i].el
      var p = el.querySelector('[data-pd-plays]')
      var l = el.querySelector('[data-pd-listeners]')
      if (p && typeof d.plays === 'number') p.textContent = fmtStat(d.plays)
      if (l && typeof d.listeners === 'number') l.textContent = fmtStat(d.listeners)
    }
  }
  function reportPlay(id) {
    if (!id) return
    fetch('/api/public/podcast/' + encodeURIComponent(id) + '/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vid: visitorId() }),
      credentials: 'same-origin',
      keepalive: true,
    })
      .then(function (r) {
        return r.json()
      })
      .then(function (d) {
        if (d && d.ok) updateStats(id, d)
      })
      .catch(function () {})
  }

  /* ---------------- 播放器显示/更新 ---------------- */
  function setArt(el, cover, fallbackChar) {
    el.textContent = ''
    if (cover) {
      var img = document.createElement('img')
      img.alt = ''
      img.decoding = 'async'
      img.src = cover
      img.onerror = function () {
        el.textContent = ''
        var span = document.createElement('span')
        span.className = 'pd-cover-ph'
        span.setAttribute('aria-hidden', 'true')
        span.textContent = fallbackChar || '播'
        el.appendChild(span)
      }
      el.appendChild(img)
    } else {
      var ph = document.createElement('span')
      ph.className = 'pd-cover-ph'
      ph.setAttribute('aria-hidden', 'true')
      ph.textContent = fallbackChar || '播'
      el.appendChild(ph)
    }
  }

  function showPlayer() {
    if (player.hasAttribute('hidden')) {
      player.removeAttribute('hidden')
      document.body.classList.add('pd-has-player')
    }
  }
  function hidePlayer() {
    player.setAttribute('hidden', '')
    document.body.classList.remove('pd-has-player')
  }

  function epLabelText(i, playing) {
    if (i < 0 || i >= episodes.length) return ''
    if (current === i) return playing ? '暂停' : savedPos(episodes[i].id) > 0 ? '继续播放' : '播放'
    return savedPos(episodes[i].id) > 0 ? '继续播放' : '播放'
  }

  function highlight() {
    for (var i = 0; i < episodes.length; i++) {
      var ep = episodes[i]
      var isCur = i === current
      ep.el.classList.toggle('is-current', isCur)
      ep.el.classList.toggle('is-playing', isCur && !audio.paused && !audio.ended)
      if (ep.label) ep.label.textContent = epLabelText(i, isCur && !audio.paused)
    }
  }

  function renderMeta() {
    if (current < 0) return
    var ep = episodes[current]
    var no = epNoText(ep.episode)
    elTitle.textContent = ep.title || '播客'
    elTitle.setAttribute('title', ep.title || '')
    var sub = [no, program.title].filter(Boolean).join(' · ')
    elSub.textContent = sub
    setArt(elArt, ep.cover || program.cover, (ep.title || '播').charAt(0))
    elNext.disabled = current >= episodes.length - 1
    var dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : ep.duration
    elDur.textContent = dur > 0 ? fmtTime(dur) : '0:00'
    document.title = (document.title.indexOf('▶ ') === 0 ? document.title.slice(2) : document.title)
    if (!audio.paused) document.title = '▶ ' + (ep.title || program.title)
  }

  function renderProgress() {
    var dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (current >= 0 ? episodes[current].duration : 0)
    var cur = audio.currentTime || 0
    if (!seeking) {
      var pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0
      elSeek.value = String(Math.round(pct * 10))
      if (elSeek.style.setProperty) elSeek.style.setProperty('--pd-pct', pct + '%')
    }
    elTime.textContent = fmtTime(cur)
    if (dur > 0) elDur.textContent = fmtTime(dur)
  }

  function renderToggle() {
    var playing = !audio.paused && !audio.ended
    elToggle.innerHTML = playing ? pauseSvg : playSvg
    elToggle.setAttribute('aria-label', playing ? '暂停' : '播放')
  }

  function updateMediaSession() {
    if (current < 0 || !('mediaSession' in navigator)) return
    var ep = episodes[current]
    try {
      var art = []
      var cover = absUrl(ep.cover || program.cover)
      if (cover) art.push({ src: cover, sizes: '512x512', type: 'image/jpeg' })
      if (window.MediaMetadata) {
        navigator.mediaSession.metadata = new window.MediaMetadata({
          title: ep.title || program.title,
          artist: program.author || program.title,
          album: program.title,
          artwork: art,
        })
      }
      navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing'
    } catch (e) {
      /* 部分浏览器对 MediaMetadata 字段挑剔，忽略 */
    }
  }

  function saveCurrent(force) {
    if (current < 0) return
    var now = Date.now()
    if (!force && now - lastSave < 800) return
    lastSave = now
    var ep = episodes[current]
    var pos = audio.currentTime || 0
    if (audio.ended) {
      lsDel(POS_PREFIX + ep.id)
    } else if (pos > 2) {
      lsSet(POS_PREFIX + ep.id, String(Math.floor(pos)))
      lsSet(LAST_KEY, ep.id)
    }
  }

  /* ---------------- 文字稿段落高亮（当前播放位置落在哪一段） ---------------- */
  var activeSegEl = null
  function highlightTranscript() {
    var segEl = null
    if (current >= 0) {
      var nodes = episodes[current].el.querySelectorAll('[data-pd-seek]')
      var cur = audio.currentTime || 0
      var pickT = -1
      for (var i = 0; i < nodes.length; i++) {
        var st = Number(nodes[i].getAttribute('data-pd-seek')) || 0
        if (st <= cur + 0.25 && st >= pickT) {
          pickT = st
          segEl = nodes[i]
        }
      }
    }
    if (segEl === activeSegEl) return
    if (activeSegEl) activeSegEl.classList.remove('is-active')
    activeSegEl = segEl
    if (activeSegEl) activeSegEl.classList.add('is-active')
  }

  /* ---------------- 核心：切集 / 播放 / 暂停 ---------------- */
  function loadEpisode(i, autoplay, startAt) {
    if (i < 0 || i >= episodes.length) return
    var ep = episodes[i]
    if (!ep.audio) return
    if (current !== i || audio.src !== absUrl(ep.audio)) {
      saveCurrent(true)
      current = i
      // startAt（文字稿段落点击）：从该秒起播；否则按上次续播进度
      resumeAt = typeof startAt === 'number' && startAt >= 0 ? startAt : savedPos(ep.id)
      audio.src = ep.audio
      audio.load()
      renderMeta()
      updateMediaSession()
    } else if (typeof startAt === 'number' && startAt >= 0) {
      try {
        audio.currentTime = startAt
      } catch (e) {
        /* 元数据未就绪时忽略（loadedmetadata 后会再对齐） */
      }
    }
    showPlayer()
    renderProgress()
    highlight()
    highlightTranscript()
    if (autoplay) {
      var p = audio.play()
      if (p && p.catch) {
        p.catch(function () {
          /* 自动播放被拦截：保持暂停态，用户点播放即可 */
          renderToggle()
          highlight()
        })
      }
    }
  }

  /** 文字稿段落点击：把当前单集（或该段所属单集）跳到指定秒数并开始播放 */
  function seekEpisode(i, t) {
    if (i < 0 || i >= episodes.length || !episodes[i].audio) return
    if (t < 0) t = 0
    loadEpisode(i, true, t)
  }

  function togglePlay() {
    if (current < 0) {
      if (!episodes.length) return
      loadEpisode(0, true)
      return
    }
    if (audio.paused || audio.ended) {
      if (audio.ended) {
        audio.currentTime = 0
        lsDel(POS_PREFIX + episodes[current].id)
      }
      var p = audio.play()
      if (p && p.catch) p.catch(function () {})
    } else {
      audio.pause()
    }
  }

  function skip(sec) {
    if (current < 0) return
    var dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0
    var t = (audio.currentTime || 0) + sec
    if (t < 0) t = 0
    if (dur > 0 && t > dur) t = Math.max(0, dur - 0.1)
    try {
      audio.currentTime = t
    } catch (e) {
      /* 元数据未就绪时忽略 */
    }
    renderProgress()
  }

  /* ---------------- audio 事件 ---------------- */
  audio.addEventListener('loadedmetadata', function () {
    if (resumeAt > 0) {
      var d = isFinite(audio.duration) ? audio.duration : 0
      // 段落时间戳 / 续播位置超出时长（如文件被替换短了）时落到片尾前一点，别倒回 0 从头放
      var target = d > 0 && resumeAt > d - 0.5 ? Math.max(0, d - 0.5) : resumeAt
      try {
        audio.currentTime = target
      } catch (e) {
        /* ignore */
      }
      resumeAt = 0
    }
    renderMeta()
    renderProgress()
    highlightTranscript()
  })
  audio.addEventListener('durationchange', function () {
    renderProgress()
  })
  audio.addEventListener('timeupdate', function () {
    renderProgress()
    highlightTranscript()
    saveCurrent(false)
    if ('mediaSession' in navigator && window.MediaPositionState && isFinite(audio.duration) && audio.duration > 0) {
      try {
        navigator.mediaSession.setPositionState({
          duration: audio.duration,
          playbackRate: audio.playbackRate,
          position: Math.min(audio.currentTime || 0, audio.duration),
        })
      } catch (e) {
        /* ignore */
      }
    }
  })
  audio.addEventListener('play', function () {
    renderToggle()
    highlight()
    renderMeta()
    updateMediaSession()
  })
  audio.addEventListener('playing', function () {
    if (current < 0) return
    var ep = episodes[current]
    if (ep && ep.id && !reportedPlay[ep.id]) {
      reportedPlay[ep.id] = 1
      reportPlay(ep.id)
    }
  })
  audio.addEventListener('pause', function () {
    renderToggle()
    highlight()
    saveCurrent(true)
    updateMediaSession()
  })
  audio.addEventListener('ended', function () {
    if (current >= 0) lsDel(POS_PREFIX + episodes[current].id)
    renderToggle()
    // 自动连播下一集（列表顺序的下一条）
    if (current < episodes.length - 1) {
      loadEpisode(current + 1, true)
    } else {
      highlight()
      highlightTranscript()
      updateMediaSession()
    }
  })
  audio.addEventListener('error', function () {
    if (current < 0) return
    elSub.textContent = '音频加载失败，请稍后重试'
    renderToggle()
    highlight()
  })
  audio.addEventListener('ratechange', renderToggle)

  /* ---------------- 进度条拖动 ---------------- */
  elSeek.addEventListener('input', function () {
    if (current < 0) return
    seeking = true
    var dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : episodes[current].duration
    var pct = Number(elSeek.value) / 10
    if (elSeek.style.setProperty) elSeek.style.setProperty('--pd-pct', pct + '%')
    if (dur > 0) elTime.textContent = fmtTime((pct / 100) * dur)
  })
  function commitSeek() {
    if (current < 0) return
    seeking = false
    var dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : episodes[current].duration
    if (dur > 0) {
      try {
        audio.currentTime = (Number(elSeek.value) / 1000) * dur
      } catch (e) {
        /* ignore */
      }
    }
    renderProgress()
  }
  elSeek.addEventListener('change', commitSeek)
  elSeek.addEventListener('pointerup', function () {
    if (seeking) commitSeek()
  })

  /* ---------------- 控件事件 ---------------- */
  elToggle.addEventListener('click', togglePlay)
  player.querySelectorAll('.pd-player-skip').forEach(function (btn) {
    btn.addEventListener('click', function () {
      skip(Number(btn.getAttribute('data-skip')) || 0)
    })
  })
  elRate.addEventListener('click', function () {
    rateIndex = (rateIndex + 1) % RATES.length
    applyRate()
    lsSet(RATE_KEY, String(RATES[rateIndex]))
    updateMediaSession()
  })
  elNext.addEventListener('click', function () {
    if (current >= 0 && current < episodes.length - 1) loadEpisode(current + 1, true)
  })
  elClose.addEventListener('click', function () {
    saveCurrent(true)
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
    current = -1
    resumeAt = 0
    hidePlayer()
    highlight()
    highlightTranscript()
    if (document.title.indexOf('▶ ') === 0) document.title = document.title.slice(2)
  })

  /* 列表里的播放按钮（封面 / 标题 / 「播放」按钮三处都是 data-pd-play）
   * 文字稿段落（data-pd-seek="秒"）：点击把该单集跳到对应位置并播放 */
  pd.addEventListener('click', function (ev) {
    var t = ev.target
    while (t && t !== pd && !(t.hasAttribute && (t.hasAttribute('data-pd-play') || t.hasAttribute('data-pd-seek')))) t = t.parentNode
    if (!t || t === pd) return
    var epEl = t
    while (epEl && epEl !== pd && !(epEl.hasAttribute && epEl.hasAttribute('data-pd-ep'))) epEl = epEl.parentNode
    if (!epEl || epEl === pd) return
    var idx = indexOfId(epEl.getAttribute('data-id'))
    if (idx < 0) return
    if (t.hasAttribute('data-pd-seek')) {
      seekEpisode(idx, Number(t.getAttribute('data-pd-seek')) || 0)
    } else if (current === idx) {
      togglePlay()
    } else {
      loadEpisode(idx, true)
    }
    if (ev.preventDefault) ev.preventDefault()
  })

  /* 复制订阅地址：/podcast.xml（优先 Clipboard API，老浏览器退回 textarea + execCommand） */
  var subBtn = pd.querySelector('[data-pd-sub-copy]')
  if (subBtn) {
    var subTimer = 0
    var subText = subBtn.textContent
    var flashCopied = function (ok) {
      subBtn.textContent = ok ? '已复制订阅地址' : '复制失败，请手动复制地址栏 /podcast.xml'
      clearTimeout(subTimer)
      subTimer = setTimeout(function () {
        subBtn.textContent = subText
      }, 1800)
    }
    subBtn.addEventListener('click', function () {
      var url = location.origin + '/podcast.xml'
      var fallback = function () {
        try {
          var ta = document.createElement('textarea')
          ta.value = url
          ta.setAttribute('readonly', '')
          ta.style.position = 'fixed'
          ta.style.opacity = '0'
          document.body.appendChild(ta)
          ta.select()
          var ok = document.execCommand('copy')
          document.body.removeChild(ta)
          flashCopied(ok)
        } catch (e) {
          flashCopied(false)
        }
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(function () {
          flashCopied(true)
        }, fallback)
      } else {
        fallback()
      }
    })
  }

  /* ---------------- 锁屏 / 通知栏控制（Media Session） ---------------- */
  if ('mediaSession' in navigator) {
    var ms = navigator.mediaSession
    var safe = function (action, fn) {
      try {
        ms.setActionHandler(action, fn)
      } catch (e) {
        /* 不支持该动作的浏览器会抛，忽略 */
      }
    }
    safe('play', function () {
      togglePlay()
    })
    safe('pause', function () {
      audio.pause()
    })
    safe('stop', function () {
      elClose.click()
    })
    safe('seekbackward', function (d) {
      skip(-((d && d.seekOffset) || SKIP_SECONDS))
    })
    safe('seekforward', function (d) {
      skip(d && d.seekOffset ? d.seekOffset : SKIP_SECONDS)
    })
    safe('seekto', function (d) {
      if (!d || typeof d.seekTime !== 'number') return
      try {
        audio.currentTime = d.seekTime
        if (d.fastSeek === false && audio.paused) audio.play().catch(function () {})
      } catch (e) {
        /* ignore */
      }
    })
    safe('previoustrack', function () {
      if (current > 0) loadEpisode(current - 1, true)
    })
    safe('nexttrack', function () {
      if (current >= 0 && current < episodes.length - 1) loadEpisode(current + 1, true)
    })
  }

  /* 离页前落一次进度（切页 / 关标签） */
  window.addEventListener('pagehide', function () {
    saveCurrent(true)
  })
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') saveCurrent(true)
  })

  /* ---------------- 进页恢复：上次听的那一集回填到播放条（暂停态，点播放从进度处续播） ---------------- */
  var lastId = lsGet(LAST_KEY)
  if (lastId !== null) {
    var li = indexOfId(lastId)
    if (li >= 0 && savedPos(episodes[li].id) > 2 && episodes[li].audio) {
      current = li
      resumeAt = savedPos(episodes[li].id)
      audio.src = episodes[li].audio
      audio.load()
      renderMeta()
      renderToggle()
      showPlayer()
      renderProgress()
      highlight()
      updateMediaSession()
    }
  } else if (episodes.length) {
    // 没听过：仅把第一集标为「可播放」高亮不必要，保持默认即可
  }
})()
