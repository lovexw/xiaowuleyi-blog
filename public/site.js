/* 博客号前台交互：点赞 + 留言（含作者回复）+ 微博折叠评论（所有主题共用，保持极小体积） */
(function () {
  'use strict'

  // 前台静态资源版本：服务端按 site.js + share-card.js 内容算好后放在 <html data-av>。
  // 按需加载的模块必须拼同一个 ?v=，否则分享卡片改了仍旧拿浏览器缓存里的旧文件。
  // 老版本 HTML（CDN 边缘副本）没有这个属性时退回原路径，与改动前行为一致。
  var AV = document.documentElement.getAttribute('data-av') || ''
  function avUrl(p) {
    return AV ? p + '?v=' + AV : p
  }

  /* 旧式裸锚点深链兜底（/weibo#wb-<id>，历史遗留的 TG 通知等）：目标微博不在当前页时改用
   * ?wb= 让服务端定位所在页再滚动；新链接都带 ?wb=，锚点必在 DOM 里，不会走到这里 */
  var wbHash = /^wb-(\d+)$/.exec(location.hash.slice(1))
  if (wbHash && location.pathname === '/weibo' && !document.getElementById('wb-' + wbHash[1])) {
    location.replace('/weibo?wb=' + wbHash[1] + '#wb-' + wbHash[1])
  }

  /* 响应不一定是 JSON：源站的 500 兜底曾经是纯文本、CF 的 502/524 是 HTML 出错页，
   * 直接 r.json() 会把「Unexpected token '服', "服务开小..."」这种原始解析错误糊到用户脸上
   * （真实踩过：图床目录 EACCES）。先读文本再尝试解析，解析不出就按状态码给人话。 */
  function readJSON(r) {
    return r.text().then(function (raw) {
      var d = null
      try {
        d = raw ? JSON.parse(raw) : null
      } catch (e) {
        d = null
      }
      if (d && d.error) throw new Error(d.error)
      if (r.status === 413) throw new Error('文件太大了，换小一点的试试')
      if (r.status === 502 || r.status === 503 || r.status === 504) throw new Error('服务器正忙，请稍后重试')
      if (!r.ok) throw new Error('服务器开小差了，请稍后再试')
      if (!d) throw new Error('服务器返回了意外的内容，请刷新重试')
      return d
    })
  }

  function postJSON(url, data) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data || {}),
    }).then(readJSON)
  }

  function getJSON(url) {
    return fetch(url).then(readJSON)
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    })
  }

  /* localStorage 安全读写：隐私加固浏览器/扩展下访问 localStorage 属性本身会抛 SecurityError，
   * 裸调用会把顶层 IIFE 打断（全站交互瘫痪），这里统一吞掉降级为「记不住但能用」 */
  function storeGet(k) {
    try {
      return localStorage.getItem(k)
    } catch (e) {
      return null
    }
  }
  function storeSet(k, v) {
    try {
      localStorage.setItem(k, v)
    } catch (e) {
      /* 隐私模式等存不进去就忽略 */
    }
  }

  /* ---------------- 页面边缘缓存旁路（服务端 src/pagecache.ts：带 query 的请求不进缓存） ----------------
   * 游客发完评论要立刻看到自己的留言：整页刷新时带 _r 时间戳绕开边缘缓存拿到实时渲染，
   * 落地后马上把参数从地址栏清掉（不污染分享链接） */
  function reloadFresh() {
    location.href = location.pathname + (location.search ? location.search + '&' : '?') + '_r=' + Date.now() + location.hash
  }
  try {
    if (/[?&]_r=\d+/.test(location.search)) history.replaceState(null, '', location.pathname + location.hash)
  } catch (e) {
    /* replaceState 不可用就留着参数，无害 */
  }

  /* ---------------- 上传前图片压缩与 WebP 转换（前台发布器；后台 editor.js 是同参数同逻辑的 ES Module 原版，改任一侧记得同步另一侧） ----------------
   * JPEG/PNG/WebP 且「超阈值或最长边超 2000px」：先降尺寸再编码，优先转 WebP（质量 0.75——
   * WebP 压缩率高，0.75 已是业内通行的视觉无损甜点，比同画质 JPEG 约再省三成，透明不丢）；
   * 旧浏览器编码不了 WebP 时回退 JPEG/PNG 口径（质量 0.82，透明 PNG 只缩尺寸不转格式）；
   * GIF 动图会压丢帧原样直传；小且尺寸合规的图直通；产物不比原图小则用原图；失败回退原文件。 */
  var IMG_COMPRESS = { MAX_DIM: 2000, MIN_BYTES: 150 * 1024, WEBP_QUALITY: 0.75, FALLBACK_QUALITY: 0.82 }

  function hasAlphaSampled(bmp) {
    var cv = document.createElement('canvas')
    cv.width = cv.height = 1
    var ctx = cv.getContext('2d')
    ctx.drawImage(bmp, 0, 0, 1, 1)
    var d = ctx.getImageData(0, 0, 1, 1).data
    return d[3] < 250
  }

  function compressImage(file) {
    return new Promise(function (resolve) {
      if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return resolve(file)
      createImageBitmap(file)
        .then(function (bmp) {
          var scale = Math.min(1, IMG_COMPRESS.MAX_DIM / Math.max(bmp.width, bmp.height))
          // 体积与尺寸都合规的直通：重编码不会更小，白耗 CPU 还平白叠一代有损
          if (file.size <= IMG_COMPRESS.MIN_BYTES && scale >= 1) {
            bmp.close && bmp.close()
            return resolve(file)
          }
          var w = Math.max(1, Math.round(bmp.width * scale))
          var h = Math.max(1, Math.round(bmp.height * scale))
          var cv = document.createElement('canvas')
          cv.width = w
          cv.height = h
          cv.getContext('2d').drawImage(bmp, 0, 0, w, h)
          cv.toBlob(function (webp) {
            if (webp && webp.type === 'image/webp') {
              bmp.close && bmp.close()
              if (webp.size >= file.size) return resolve(file)
              var wname = (file.name || 'image').replace(/\.[^.]+$/, '') + '.webp'
              return resolve(new File([webp], wname, { type: 'image/webp' }))
            }
            var toJpeg = file.type !== 'image/png' || !hasAlphaSampled(bmp)
            bmp.close && bmp.close()
            if (scale >= 1 && !toJpeg) return resolve(file)
            cv.toBlob(function (blob) {
              if (!blob || blob.size >= file.size) return resolve(file)
              var name = (file.name || 'image').replace(/\.[^.]+$/, '') + (toJpeg ? '.jpg' : '.png')
              resolve(new File([blob], name, { type: toJpeg ? 'image/jpeg' : 'image/png' }))
            }, toJpeg ? 'image/jpeg' : 'image/png', IMG_COMPRESS.FALLBACK_QUALITY)
          }, 'image/webp', IMG_COMPRESS.WEBP_QUALITY)
        })
        .catch(function () {
          resolve(file)
        })
    })
  }

  // 与后端 weiboTime 保持一致：今年「10月3日 14:20」，往年带年份
  // 统一按北京时间（UTC+8）口径：+8h 后用 getUTC* 取墙上时间，
  // 与服务端 SSR 渲染同源，避免 0-8 点内容跨天、同屏两套时区
  function fmtTime(ts) {
    var d = new Date(Number(ts) + 8 * 3600e3)
    if (isNaN(d.getTime())) return ''
    function p(x) {
      return ('0' + x).slice(-2)
    }
    var hm = p(d.getUTCHours()) + ':' + p(d.getUTCMinutes())
    var now = new Date(Date.now() + 8 * 3600e3)
    if (d.getUTCFullYear() === now.getUTCFullYear()) return d.getUTCMonth() + 1 + '月' + d.getUTCDate() + '日 ' + hm
    return d.getUTCFullYear() + '年' + (d.getUTCMonth() + 1) + '月' + d.getUTCDate() + '日'
  }

  /* ---------------- 发布器 / 卡片编辑共用的小工具 ---------------- */
  // 配图缩略图串（× 删除按钮由各自容器事件委托处理）
  function tileHtml(images) {
    return images
      .map(function (u, i) {
        return (
          '<span class="wb-composer-tile"><img src="' + esc(u) + '" alt="">' +
          '<button type="button" class="wb-composer-tile-del" data-i="' + i + '" title="' + '移除' + '">×</button></span>'
        )
      })
      .join('')
  }

  function uploadImage(file) {
    var fd = new FormData()
    fd.append('file', file)
    // 走 readJSON：非 JSON 响应（源站 500 兜底 / CF 出错页）不再抛「Unexpected token」
    return fetch('/api/admin/upload', { method: 'POST', body: fd })
      .then(readJSON)
      .then(function (d) {
        return d.url
      })
  }

  // 上传前压缩（compressImage 定义在上方）
  function uploadCompressed(file) {
    return compressImage(file).then(uploadImage)
  }

  /* ---------------- 微博视频（B19）：一条微博最多 1 个视频，≤25MB ----------------
   * 体积与类型口径跟 src/store.ts 的 MAX_UPLOAD_BYTES / 上传白名单一致；少数安卓浏览器
   * file.type 为空，按扩展名兜底。上传走 XHR 是为了 upload.onprogress——25MB 不能是一段无声的等待。
   * 元数据与封面帧都是 best-effort：拿不到就退化成无封面卡，绝不阻塞发布。
   */
  var VIDEO_MAX_BYTES = 25 * 1024 * 1024
  // accept 用 video/*：iOS 的「照片图库」选择器按 accept 过滤，只列 video/mp4 会把 iPhone 拍的
  // .mov 视频整批筛掉（图库里一个视频都不显示，2026-10-13 站长手机实测）；格式把关改到上传前做
  var VIDEO_ACCEPT = 'video/*'
  var VIDEO_EXT_RE = /\.(mp4|webm|mov)$/i

  /** 选中的文件按视频处理（真正的格式判定在 prepareVideo：能归一化成 mp4 的才算） */
  function isVideoFile(f) {
    if (!f) return false
    return /^video\//i.test(f.type || '') || (!f.type && VIDEO_EXT_RE.test(f.name || ''))
  }

  /** ISO-BMFF 容器归一化：iPhone 拍的是 .mov（ftyp 主品牌 'qt  '），结构本就是 ISO-BMFF，
   *  但浏览器与「只收 mp4/webm」的上传端点都不认 QuickTime 容器。这里原地把 ftyp 里的
   *  'qt  ' 品牌改写成 'isom'（= 标准 mp4 品牌），H.264 / AAC 的 iPhone 视频改完即全平台可放。
   *  head 是文件头若干字节的 Uint8Array；改了返回 true，没找到 ftyp / 品牌不是 qt 返回 false。 */
  function patchFtypBrand(head) {
    var at = -1
    for (var i = 0; i + 8 <= head.length; i++) {
      if (head[i] === 0x66 && head[i + 1] === 0x74 && head[i + 2] === 0x79 && head[i + 3] === 0x70) {
        at = i // 'ftyp'
        break
      }
    }
    if (at < 4) return false
    var size = (head[at - 4] << 24) | (head[at - 3] << 16) | (head[at - 2] << 8) | head[at - 1]
    var end = size > 16 && size <= head.length ? at - 4 + size : head.length
    var patched = false
    for (var j = at + 4; j + 4 <= end; j += 4) {
      // 品牌位按 4 字节对齐：'qt  ' 与 'qt' 两种写法都认
      if (head[j] === 0x71 && head[j + 1] === 0x74 && (head[j + 2] === 0x20 || head[j + 3] === 0x20)) {
        head[j] = 0x69 // i
        head[j + 1] = 0x73 // s
        head[j + 2] = 0x6f // o
        head[j + 3] = 0x6d // m
        patched = true
      }
    }
    return patched
  }

  /** 粗略探测有没有 HEVC（'hvc1' / 'hev1' 样本描述）：moov 可能在文件头也可能在尾，
   *  前后各扫 1MB 就够（超过 25MB 的视频本来也传不上来）。找不到一律当没有，不打扰用户。 */
  function detectHevc(file) {
    var MAX = 1024 * 1024
    var parts = [file.slice(0, Math.min(MAX, file.size))]
    if (file.size > MAX) parts.push(file.slice(Math.max(0, file.size - MAX)))
    return Promise.all(
      parts.map(function (p) {
        return p.arrayBuffer()
      })
    ).then(function (bufs) {
      for (var i = 0; i < bufs.length; i++) {
        var b = new Uint8Array(bufs[i])
        for (var j = 0; j + 4 <= b.length; j++) {
          if (
            (b[j] === 0x68 && b[j + 1] === 0x76 && b[j + 2] === 0x63 && b[j + 3] === 0x31) ||
            (b[j] === 0x68 && b[j + 1] === 0x65 && b[j + 2] === 0x76 && b[j + 3] === 0x31)
          )
            return true
        }
      }
      return false
    })
  }

  /** 重声明视频类型（扩展名一起对齐）：给了 patchedHead 就用改写过的文件头重组（Blob 拼接零拷贝） */
  function retypeVideo(file, mime, ext, patchedHead) {
    var name = (file.name || 'video').replace(/\.[^.]+$/, '') + '.' + ext
    return patchedHead
      ? new File([patchedHead, file.slice(64)], name, { type: mime })
      : new File([file], name, { type: mime })
  }

  /** 上传前的视频整理：**只认文件头，不信任浏览器声明的 MIME**（与服务端「只认魔数」同口径）——
   *  - ISO-BMFF（有 ftyp）：品牌是 'qt  ' 的（iPhone 拍的 .mov）原地改写成 'isom'，其余品牌字节原样，
   *    统一按 mp4 声明上传（本来就是同族容器），H.264 / AAC 的 iPhone 视频改完即全平台可放；
   *  - WebM（EBML 魔数）：按 webm 声明；
   *  - 其它容器（avi / mkv / flv…）：回 error，前端提示换格式。
   *  只读文件头 64 字节，不把整段视频读进内存。
   *  2026-10-13 回归：此前把「品牌无需改写」当成「不认识的格式」直接拒——macOS 把 .mp4 报成
   *  video/quicktime（内容品牌 isom）时会误拒；现在只要有 ftyp 就照收。 */
  function prepareVideo(file) {
    return file
      .slice(0, 64)
      .arrayBuffer()
      .then(function (buf) {
        var head = new Uint8Array(buf)
        // WebM：EBML 魔数 1A 45 DF A3
        if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3)
          return { file: retypeVideo(file, 'video/webm', 'webm'), hevc: false }
        patchFtypBrand(head) // 有 'qt  ' 品牌就顺手改写，没有就保持字节原样
        var hasFtyp = false
        for (var i = 0; i + 4 <= head.length; i++) {
          if (head[i] === 0x66 && head[i + 1] === 0x74 && head[i + 2] === 0x79 && head[i + 3] === 0x70) {
            hasFtyp = true
            break
          }
        }
        if (!hasFtyp) return { error: true }
        return detectHevc(file).then(function (hevc) {
          return { file: retypeVideo(file, 'video/mp4', 'mp4', head), hevc: hevc }
        })
      })
  }

  function fmtSize(n) {
    if (!n) return ''
    if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + 'KB'
    return (n / 1024 / 1024).toFixed(1) + 'MB'
  }

  function fmtDuration(sec) {
    var s = Math.round(sec || 0)
    if (!s) return ''
    var m = Math.floor(s / 60)
    var r = s % 60
    return m + ':' + (r < 10 ? '0' + r : r)
  }

  /** 上传视频（带百分比回调）：先做容器归一化（iPhone 的 .mov → mp4，见 prepareVideo），
   *  再走 raw 上传。失败抛 Error，文案与服务端 jsonError 同源；成功时带上 hevc 标记供调用方提示。 */
  function uploadVideo(file, onProgress) {
    return prepareVideo(file).then(function (prep) {
      if (prep.error) throw new Error('只支持 MP4 / WebM 视频')
      return uploadVideoRaw(prep.file, onProgress).then(function (d) {
        // 服务端嗅探出的编码是权威（客户端只读文件头，可能漏判）；任一侧认出来都算 HEVC
        d.hevc = prep.hevc || d.codec === 'hevc'
        return d
      })
    })
  }

  /** 真正发往 /admin/upload 的那一步（XHR 取进度） */
  function uploadVideoRaw(file, onProgress) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest()
      xhr.open('POST', '/api/admin/upload')
      // 不收 json：413 这类响应体是纯文本（「请求体过大」），按 json 读会变成 null，
      // 页面只显示笼统的「上传失败」——2026-10-13 那次 413 就是这么被藏住的
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100))
      }
      xhr.onload = function () {
        var d = {}
        try {
          d = JSON.parse(xhr.responseText || '{}') || {}
        } catch (e) {
          d = {}
        }
        if (xhr.status >= 200 && xhr.status < 300 && d.url) return resolve(d)
        var serverMsg = d.error || (xhr.status >= 500 ? '服务器开小差了，请稍后再试' : (xhr.responseText || '').trim())
        reject(new Error(serverMsg ? serverMsg.slice(0, 80) : '上传失败' + '（HTTP ' + xhr.status + '）'))
      }
      xhr.onerror = function () {
        reject(new Error('网络错误，上传失败'))
      }
      var fd = new FormData()
      fd.append('file', file)
      xhr.send(fd)
    })
  }

  /** 读视频元数据（宽高 + 时长）：只用于提示语与无封面时的占位比例，失败回调 null */
  function readVideoMeta(file, cb) {
    var url = ''
    var settled = false
    function finish(m) {
      if (settled) return
      settled = true
      try {
        URL.revokeObjectURL(url)
      } catch (e) {
        /* 老浏览器没有 revokeObjectURL 也不影响 */
      }
      cb(m)
    }
    try {
      url = URL.createObjectURL(file)
    } catch (e) {
      return cb(null)
    }
    var v = document.createElement('video')
    v.preload = 'metadata'
    v.muted = true
    v.addEventListener('loadedmetadata', function () {
      finish({ w: v.videoWidth || 0, h: v.videoHeight || 0, duration: v.duration || 0 })
    })
    v.addEventListener('error', function () {
      finish(null)
    })
    setTimeout(function () {
      finish(null)
    }, 6000)
    v.src = url
  }

  /** 抽第一帧当封面帧（最长边压到 1280 省体积）：失败 / 超时回调 null，卡片退化成无封面 */
  function grabVideoPoster(file, cb) {
    var url = ''
    var settled = false
    function finish(shot) {
      if (settled) return
      settled = true
      try {
        URL.revokeObjectURL(url)
      } catch (e) {
        /* 同上 */
      }
      cb(shot)
    }
    try {
      url = URL.createObjectURL(file)
    } catch (e) {
      return cb(null)
    }
    var v = document.createElement('video')
    v.preload = 'auto'
    v.muted = true
    v.setAttribute('playsinline', '')
    v.setAttribute('webkit-playsinline', '')
    v.addEventListener('loadeddata', function () {
      try {
        var sw = v.videoWidth || 0
        var sh = v.videoHeight || 0
        if (!sw || !sh) return finish(null)
        var scale = Math.min(1, 1280 / Math.max(sw, sh))
        var cv = document.createElement('canvas')
        cv.width = Math.max(1, Math.round(sw * scale))
        cv.height = Math.max(1, Math.round(sh * scale))
        cv.getContext('2d').drawImage(v, 0, 0, cv.width, cv.height)
        cv.toBlob(function (blob) {
          finish(blob ? { blob: blob, w: sw, h: sh } : null)
        }, 'image/jpeg', 0.82)
      } catch (e) {
        finish(null)
      }
    })
    v.addEventListener('error', function () {
      finish(null)
    })
    setTimeout(function () {
      finish(null)
    }, 10000)
    v.src = url
  }

  /** 视频预览块（发布器与卡片编辑器共用）：复用图片格样式，进度看按钮文字 */
  function videoTileHtml(v, meta) {
    var poster = v.poster ? ' poster="' + esc(v.poster) + '"' : ''
    return (
      '<span class="wb-composer-tile wb-composer-tile--video" title="' + esc(meta || '') + '">' +
      '<video src="' + esc(v.url) + '"' + poster + ' muted playsinline preload="metadata"></video>' +
      '<button type="button" class="wb-composer-tile-del" data-video-del title="' + '移除' + '">×</button>' +
      '</span>'
    )
  }

  // 动态 file input 必须先挂到 DOM 再 click：iOS Safari 对游离节点的选图器能打开、
  // 能选照片，但 change 不回填（文件永远回不到页面），上传静默失败且无任何提示——
  // 手机上「选了图却没动静」即此。挂 body 隐藏，读完文件 / 用户取消即摘除。
  function pickFiles(opts, onFiles) {
    var input = document.createElement('input')
    input.type = 'file'
    if (opts.accept) input.accept = opts.accept
    if (opts.multiple) input.multiple = true
    input.hidden = true
    input.addEventListener('cancel', function () {
      input.remove()
    })
    input.addEventListener('change', function () {
      var files = input.files
      input.remove()
      onFiles(files)
    })
    document.body.appendChild(input)
    input.click()
  }

  /* ---------------- 顶部导航「分类话题」折叠菜单：点外部 / Esc 收起 ----------------
   * 打开时给导航挂 snav-open：横滑形态（overflow-x:auto）下 WebKit 把滚动容器内 fixed 子元素
   * 按容器定位（iOS 实测菜单被剪掉），主题 CSS 据此放开裁剪、菜单转导航锚定的 absolute */
  document.addEventListener('toggle', function (e) {
    var d = e.target
    if (!d || !d.classList || !d.classList.contains('snav-dd')) return
    var nav = d.closest ? d.closest('nav') : null
    if (nav) nav.classList[d.open ? 'add' : 'remove']('snav-open')
  }, true)
  function closeNavMenus(except) {
    var open = document.querySelectorAll('details.snav-dd[open]')
    for (var i = 0; i < open.length; i++) {
      if (!except || !open[i].contains(except)) open[i].removeAttribute('open')
    }
  }
  document.addEventListener('click', function (e) {
    closeNavMenus(e.target)
  })
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeNavMenus(null)
  })

  /* ---------------- 点赞（文章 + 微博 + 播客单集，localStorage 防重复，可再点取消） ---------------- */
  // 刷新/回访时按 localStorage 回填已赞样式：否则按钮看着没赞过，再点一次反而变成取消赞
  document.querySelectorAll('.like-btn').forEach(function (btn) {
    var type = btn.getAttribute('data-type')
    var isWeibo = type === 'weibo'
    var isPodcast = type === 'podcast'
    var targetId = isWeibo || isPodcast ? btn.getAttribute('data-id') : btn.getAttribute('data-slug')
    var prefix = isWeibo ? 'wb-' : isPodcast ? 'pd-' : ''
    if (targetId && storeGet('bloghao-liked-' + prefix + targetId) === '1') {
      btn.classList.add('liked')
    }
  })
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('.like-btn') : null
    if (!btn) return
    e.preventDefault()
    var type = btn.getAttribute('data-type')
    var isWeibo = type === 'weibo'
    var isPodcast = type === 'podcast'
    var targetId = isWeibo || isPodcast ? btn.getAttribute('data-id') : btn.getAttribute('data-slug')
    if (!targetId || btn.dataset.busy) return
    var key = 'bloghao-liked-' + (isWeibo ? 'wb-' : isPodcast ? 'pd-' : '') + targetId
    var url = isWeibo
      ? '/api/public/like/weibo/' + encodeURIComponent(targetId)
      : isPodcast
        ? '/api/public/like/podcast/' + encodeURIComponent(targetId)
        : '/api/public/like/' + encodeURIComponent(targetId)
    var liked = storeGet(key) === '1'
    btn.dataset.busy = '1'
    postJSON(url, { delta: liked ? -1 : 1 })
      .then(function (d) {
        storeSet(key, liked ? '0' : '1')
        btn.classList.toggle('liked', !liked)
        var count = btn.querySelector('[data-count]')
        if (count && typeof d.likes === 'number') count.textContent = String(d.likes)
        // 点赞成功心跳一下（取消赞不弹）：Web Animations API 不可用就安静跳过
        if (!liked && btn.animate) {
          btn.animate(
            [
              { transform: 'scale(1)' },
              { transform: 'scale(1.25)', offset: 0.35 },
              { transform: 'scale(0.92)', offset: 0.65 },
              { transform: 'scale(1)' },
            ],
            { duration: 420, easing: 'ease-out' }
          )
        }
      })
      .catch(function () {})
      .finally(function () {
        delete btn.dataset.busy
      })
  })

  /* ---------------- 游客 QQ 头像（评论头像 C2 扩展，三处评论表单共用） ----------------
   * 选填：填了才抓头像；正则与 utils.ts isValidQQ 同款镜像（改任一侧记得同步）；
   * 填错给提示但不静默丢弃——游客自己决定改还是清空；上次填过的 QQ 存本机自动回填 */
  function guestQQ(form, tipEl) {
    var input = form.querySelector('[name=qq]')
    var qq = input ? input.value.trim() : ''
    if (!qq) return ''
    if (!/^[1-9][0-9]{4,10}$/.test(qq)) {
      if (tipEl) tipEl.textContent = 'QQ 号格式不对（5-11 位数字，不以 0 开头），可留空或修改后再发'
      if (input) input.focus()
      return null
    }
    return qq
  }
  var savedQQ = storeGet('cmt-qq') || ''
  if (savedQQ) {
    var qqInputs = document.querySelectorAll('input[name=qq]')
    for (var qi = 0; qi < qqInputs.length; qi++) if (!qqInputs[qi].value) qqInputs[qi].value = savedQQ
  }

  /* ---------------- 文章留言（管理员可回复：楼中楼） ---------------- */
  var form = document.getElementById('comment-form')
  if (form) {
    var tipEl = form.querySelector('.cmt-tip')
    var tipDefault = tipEl ? tipEl.textContent : ''
    var parentIdInput = form.querySelector('[name=parentId]')
    var nicknameInput = form.querySelector('[name=nickname]')
    var replyId = 0

    function setReply(id, name) {
      replyId = id || 0
      if (parentIdInput) parentIdInput.value = replyId ? String(replyId) : ''
      if (nicknameInput) nicknameInput.required = !replyId
      if (!tipEl) return
      if (!replyId) {
        tipEl.textContent = tipDefault
        return
      }
      tipEl.innerHTML =
        '回复' + ' @' + esc(name) + ' <button type="button" class="cmt-reply-cancel">' + '取消' + '</button>'
      var cancel = tipEl.querySelector('.cmt-reply-cancel')
      if (cancel)
        cancel.addEventListener('click', function () {
          setReply(0, '')
        })
      form.scrollIntoView({ behavior: 'smooth', block: 'center' })
      var ta = form.querySelector('[name=content]')
      if (ta) ta.focus()
    }

    document.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.cmt-reply-btn') : null
      if (!btn) return
      e.preventDefault()
      setReply(Number(btn.getAttribute('data-reply')), btn.getAttribute('data-name') || '')
    })

    form.addEventListener('submit', function (e) {
      e.preventDefault()
      var btn = form.querySelector('.cmt-submit')
      var content = form.querySelector('[name=content]')
      var link = form.querySelector('[name=link]')
      if (!content.value.trim()) return
      // 管理员表单没有昵称输入（服务端直接取作者身份），访客留言必须填昵称
      if (nicknameInput && !replyId && !nicknameInput.value.trim()) return
      var qq = guestQQ(form, tipEl)
      if (qq === null) return
      var label = btn.textContent
      btn.textContent = '发送中…'
      btn.disabled = true
      // 播客单集评论（/podcast/:id）：表单带 data-podcast-id，提交到单集评论端点；文章表单仍带 data-slug
      var pdId = form.getAttribute('data-podcast-id')
      var cmtBody = {
        nickname: nicknameInput ? nicknameInput.value.trim() : '',
        content: content.value.trim(),
        link: link ? link.value : '',
        qq: qq || undefined,
        parentId: replyId || undefined,
      }
      if (!pdId) cmtBody.slug = form.getAttribute('data-slug')
      postJSON(pdId ? '/api/public/podcast/' + encodeURIComponent(pdId) + '/comments' : '/api/public/comments', cmtBody)
        .then(function (d) {
          if (qq) storeSet('cmt-qq', qq)
          if (d && d.pending) {
            if (tipEl) tipEl.textContent = '已提交，审核通过后展示'
            content.value = ''
            setReply(0, '')
            btn.textContent = label
            btn.disabled = false
          } else {
            if (tipEl) tipEl.textContent = '留言成功，感谢参与 🙂'
            setTimeout(function () {
              reloadFresh()
            }, 600)
          }
        })
        .catch(function (err) {
          if (tipEl) tipEl.textContent = err.message || '发送失败，请重试'
          btn.textContent = label
          btn.disabled = false
        })
    })
  }

  /* ---------------- 留言板（/guestbook：访客留言 + 作者回复，结构与文章留言一致） ---------------- */
  var gbForm = document.getElementById('guestbook-form')
  if (gbForm) {
    var gbTip = gbForm.querySelector('.cmt-tip')
    var gbTipDefault = gbTip ? gbTip.textContent : ''
    var gbParentInput = gbForm.querySelector('[name=parentId]')
    var gbNickname = gbForm.querySelector('[name=nickname]')

    function gbSetReply(id, name) {
      gbForm.dataset.replyId = id ? String(id) : ''
      if (gbParentInput) gbParentInput.value = id ? String(id) : ''
      if (gbNickname) gbNickname.required = !id
      if (!gbTip) return
      if (!id) {
        gbTip.textContent = gbTipDefault
        return
      }
      gbTip.innerHTML = '回复' + ' @' + esc(name) + ' <button type="button" class="cmt-reply-cancel">' + '取消' + '</button>'
      var cancel = gbTip.querySelector('.cmt-reply-cancel')
      if (cancel)
        cancel.addEventListener('click', function () {
          gbSetReply(0, '')
        })
      gbForm.scrollIntoView({ behavior: 'smooth', block: 'center' })
      var ta = gbForm.querySelector('[name=content]')
      if (ta) ta.focus()
    }

    document.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.cmt-reply-btn') : null
      // 本监听是 document 级（文章页也注册），文章页没有 guestbook 容器——必须先判空
      var gb = document.getElementById('guestbook')
      if (!btn || !gb || !gb.contains(btn)) return
      e.preventDefault()
      gbSetReply(Number(btn.getAttribute('data-reply')), btn.getAttribute('data-name') || '')
    })

    gbForm.addEventListener('submit', function (e) {
      e.preventDefault()
      var btn = gbForm.querySelector('.cmt-submit')
      var content = gbForm.querySelector('[name=content]')
      var link = gbForm.querySelector('[name=link]')
      if (!content.value.trim()) return
      // 管理员表单没有昵称输入（服务端直接取作者身份），访客留言必须填昵称
      if (gbNickname && !gbForm.dataset.replyId && !gbNickname.value.trim()) return
      var qq = guestQQ(gbForm, gbTip)
      if (qq === null) return
      var label = btn.textContent
      btn.textContent = '发送中…'
      btn.disabled = true
      postJSON('/api/public/guestbook', {
        nickname: gbNickname ? gbNickname.value.trim() : '',
        content: content.value.trim(),
        link: link ? link.value : '',
        qq: qq || undefined,
        parentId: gbForm.dataset.replyId ? Number(gbForm.dataset.replyId) : undefined,
      })
        .then(function (d) {
          if (qq) storeSet('cmt-qq', qq)
          if (d && d.pending) {
            if (gbTip) gbTip.textContent = '已提交，审核通过后展示'
            content.value = ''
            gbSetReply(0, '')
            btn.textContent = label
            btn.disabled = false
          } else {
            if (gbTip) gbTip.textContent = '留言成功，感谢参与 🙂'
            setTimeout(function () {
              reloadFresh()
            }, 600)
          }
        })
        .catch(function (err) {
          if (gbTip) gbTip.textContent = err.message || '发送失败，请重试'
          btn.textContent = label
          btn.disabled = false
        })
    })
  }

  /* ---------------- 微信表情（[微笑] → 站内小图，表与 src/emoji.ts 同源经 /api/public/emoji 下发） ----------------
   * 声明在大 IIFE 顶层：wbTextHtml（下方嵌套块）与微博评论渲染（本层）共用；文章/微博/评论的 SSR
   * 直出由服务端 replaceEmoji 完成，这里只负责客户端就地重渲染。表未拉到时降级为纯文本码。
   * 镜像测试（tests/emoji.test.ts）把本段与 wbTextHtml 段切片拼接执行，双端同输入比对输出 */
  var WXQ_CODES
  var WXQ_BASE = '/emoji/'
  // 文本码 token：[名称]，名称里排除属性/实体特征字符（= ; & < > " ' / \）——与服务端同口径
  var WXQ_TOKEN_RE = /\[([^\[\]=;&<>"'/\\\n]{1,12})\]/g
  function wxqTokenHtml(token) {
    if (!WXQ_CODES) return token
    var name = token.slice(1, -1)
    if (!Object.prototype.hasOwnProperty.call(WXQ_CODES, name)) return token
    return (
      '<img class="wxq-emoji" style="width:1.4em;height:1.4em;vertical-align:-0.2em;" src="' +
      WXQ_BASE +
      WXQ_CODES[name] +
      '.png" alt="' +
      token +
      '" loading="lazy">'
    )
  }
  // 与 src/emoji.ts replaceEmoji 同口径：只替换 <> 标签外的 token（esc 后文本里的 < 已是 &lt;，
  // 不会误入标签态），hasOwnProperty 防原型链属性，查不到原样保留
  function wxqReplace(escaped) {
    if (!WXQ_CODES) return escaped
    var out = ''
    var last = 0
    var inTag = false
    WXQ_TOKEN_RE.lastIndex = 0
    var m
    while ((m = WXQ_TOKEN_RE.exec(escaped))) {
      var between = escaped.slice(last, m.index)
      for (var i = 0; i < between.length; i++) {
        var ch = between.charAt(i)
        if (ch === '<') inTag = true
        else if (ch === '>') inTag = false
      }
      out += between + (inTag ? m[0] : wxqTokenHtml(m[0]))
      last = m.index + m[0].length
    }
    return out + escaped.slice(last)
  }
  // 拉取映射表（镜像测试切片到本行之前，Node 里不会真的发请求；失败保持降级）
  fetch('/api/public/emoji')
    .then(function (r) {
      return r.ok ? r.json() : null
    })
    .then(function (d) {
      if (d && d.codes && d.base) {
        WXQ_CODES = d.codes
        WXQ_BASE = d.base
      }
    })
    .catch(function () {})

  /* ---------------- 管理员在前台删评论（文章 / 留言板 / 微博评论三处共用） ----------------
   * 按钮由服务端（commentsHtml）或这里（微博评论客户端渲染）只对登录管理员渲染，访客 HTML 里不存在；
   * 写操作复用后台 /api/admin/comments/:id（会话鉴权，连带删掉其下楼中楼，不可恢复——评论没有回收站）。
   */
  function cmtResetReplyIfDeleted(form, id) {
    if (!form) return
    var hidden = form.querySelector('[name=parentId]')
    var target = (hidden && hidden.value) || form.dataset.replyId || ''
    if (String(target) !== String(id)) return
    // 复用它自己的「取消」键还原回复态（各表单的状态在各自闭包里，这里不伸手进去）
    var cancel = form.querySelector('.cmt-reply-cancel, .wb-cmt-reply-cancel')
    if (cancel) cancel.click()
  }

  function deleteComment(btn, id) {
    var item = btn.closest ? btn.closest('.cmt-item, .wb-cmt-item') : null
    var form = (btn.closest('.cmt-section') || btn.closest('.wb-cmt') || document).querySelector('.cmt-form, .wb-cmt-form')
    var tipEl = form && form.querySelector('.cmt-tip, .wb-cmt-tip')
    var tipDefault = tipEl ? tipEl.textContent : ''
    btn.disabled = true
    fetch('/api/admin/comments/' + encodeURIComponent(id), { method: 'DELETE' })
      .then(function (r) {
        return r.json().then(function (d) {
          if (!r.ok) throw new Error((d && d.error) || '删除失败')
          return d
        })
      })
      .then(function () {
        // 删掉的条目连同其子回复一起摘掉，再按 DOM 实际数量修计数（比按 1 减更稳）
        if (item) item.remove()
        cmtResetReplyIfDeleted(form, id)
        var card = btn.closest('.wb-card')
        if (card) {
          var wbCount = card.querySelector('.wb-cmt-count')
          if (wbCount) {
            var panel = card.querySelector('.wb-cmt')
            var left = panel ? panel.querySelectorAll('.wb-cmt-item').length : 0
            wbCount.textContent = String(left)
          }
        }
        var section = btn.closest('.cmt-section')
        if (section) {
          var c = section.querySelector('.cmt-count')
          if (c) c.textContent = String(section.querySelectorAll('.cmt-item').length)
        }
      })
      .catch(function (err) {
        if (tipEl) {
          tipEl.textContent = (err && err.message) || '删除失败'
          setTimeout(function () { tipEl.textContent = tipDefault }, 4000)
        }
        btn.disabled = false
      })
  }

  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('.cmt-del-btn, .wb-cmt-del-btn') : null
    if (!btn) return
    e.preventDefault()
    var id = btn.getAttribute('data-cmt-del')
    if (!id) return
    if (!confirm('删除这条评论？其下的回复会一并删除，且不可恢复。')) return
    deleteComment(btn, id)
  })

  /* ---------------- 微博卡片：折叠评论区 ---------------- */
  var authPromise = null
  function authState() {
    if (!authPromise) authPromise = getJSON('/api/auth/state').catch(function () { return { user: null } })
    return authPromise
  }

  // 平铺评论 → 楼中楼（父评论被删的回复按顶层展示）。
  function renderWeiboComments(panel, comments, isAdmin, adminAvatar) {
    var listEl = panel.querySelector('[data-role=list]')
    if (!listEl) return
    var byParent = {}
    var ids = {}
    comments.forEach(function (c) {
      ids[c.id] = true
    })
    var tops = []
    comments.forEach(function (c) {
      if (!c.parent_id || !ids[c.parent_id]) tops.push(c)
      else (byParent[c.parent_id] = byParent[c.parent_id] || []).push(c)
    })
    if (!comments.length) {
      listEl.innerHTML = '<p class="wb-cmt-empty">' + '还没有评论，来抢沙发～' + '</p>'
      return
    }
    // 评论头像位（服务端 commentAvatarHtml 的 ES5 手工镜像，改任一侧记得同步）：
    // 作者（管理员）发言用站点头像（adminAvatar，接口随列表下发）；游客自填 QQ 抓取转存的
    // 站内头像（接口只出 /images/ 地址，qq 本体永不下发）；其余退回昵称首字块
    function avatarHtml(c) {
      if (Number(c.is_admin) && adminAvatar) return '<img class="wb-cmt-avatar wb-cmt-avatar-img" src="' + esc(adminAvatar) + '" alt="">'
      if (c.avatar) return '<img class="wb-cmt-avatar wb-cmt-avatar-img" src="' + esc(c.avatar) + '" alt="">'
      var ch = (c.nickname || ('客')).charAt(0) || ('客')
      return '<span class="wb-cmt-avatar" aria-hidden="true">' + esc(ch) + '</span>'
    }
    function item(c, nested, floor) {
      var replyBtn = '<button type="button" class="wb-cmt-reply-btn" data-reply="' + c.id + '" data-name="' + esc(c.nickname) + '">' + '回复' + '</button>'
      var body = '<div class="wb-cmt-body">' + wxqReplace(esc(c.content)) + '</div>'
      var html =
        '<li class="wb-cmt-item' + (nested ? ' wb-cmt-nested' : '') + '" id="wbc-' + c.id + '">' +
        '<div class="wb-cmt-head">' + avatarHtml(c) + '<span class="wb-cmt-name">' + esc(c.nickname) +
        (Number(c.is_admin) ? '<span class="wb-cmt-badge">' + '楼主' + '</span>' : '') +
        '</span><span class="wb-cmt-time">' + fmtTime(c.created_at) + '</span>' +
        // IP 属地：接口在 showCommentRegion 开启时才带 ip_region（已是服务端格式化好的标签），与楼号同款小灰字
        (c.ip_region ? '<span class="wb-cmt-region" style="font-size:11px;opacity:0.45">' + esc(c.ip_region) + '</span>' : '') +
        (floor ? '<span class="wb-cmt-floor" style="font-size:11px;opacity:0.45;font-variant-numeric:tabular-nums">#' + floor + '</span>' : '') +
        (isAdmin
          ? replyBtn +
            '<button type="button" class="wb-cmt-del-btn" data-cmt-del="' + c.id + '" title="' + '删除这条评论（其下回复一并删除，不可恢复）' + '">' + '删除' + '</button>'
          : '') +
        '</div>' + body
      var kids = byParent[c.id] || []
      if (kids.length) html += '<ul class="wb-cmt-children">' + kids.map(function (k) { return item(k, true) }).join('') + '</ul>'
      return html + '</li>'
    }
    listEl.innerHTML = '<ul class="wb-cmt-list">' + tops.map(function (c, i) { return item(c, false, i + 1) }).join('') + '</ul>'
  }

  // 失败可重试：以前展开时先把 dataset.loaded 打上，一次瞬时失败（容器重建、跨境链路抖动、
  // 隐私插件拦请求）就永久卡在「评论加载失败」，收起再展开也不会重拉，只能刷新整页。
  // 现在：加载中单独标记防并发；成功才打 loaded；首次失败 700ms 自动重试一次；
  // 再失败给明确的「点击重试」按钮并清掉标记，下次展开仍会重拉。
  function loadWeiboComments(panel, retried) {
    var listEl = panel.querySelector('[data-role=list]')
    var wbId = panel.getAttribute('data-wb-cmt')
    if (!listEl || !wbId || panel.dataset.loading === '1') return
    panel.dataset.loading = '1'
    listEl.innerHTML = '<p class="wb-cmt-loading">' + '加载中…' + '</p>'
    Promise.all([getJSON('/api/public/weibo/' + encodeURIComponent(wbId) + '/comments'), authState()])
      .then(function (rs) {
        renderWeiboComments(panel, (rs[0] && rs[0].comments) || [], !!(rs[1] && rs[1].user), (rs[0] && rs[0].adminAvatar) || '')
        panel.dataset.loaded = '1'
        delete panel.dataset.loading
      })
      .catch(function () {
        delete panel.dataset.loading
        delete panel.dataset.loaded
        if (!retried) {
          setTimeout(function () { loadWeiboComments(panel, true) }, 700)
          return
        }
        listEl.innerHTML = '<p class="wb-cmt-empty">' + '评论加载失败，稍后再试' +
          ' <button type="button" class="wb-cmt-retry" style="margin-left:6px;padding:2px 10px;border:1px solid currentColor;border-radius:999px;background:transparent;color:inherit;font-size:12px;cursor:pointer">' + '点击重试' + '</button></p>'
      })
  }

  // 展开 / 收起（首次展开时拉取评论）
  document.addEventListener('click', function (e) {
    var toggle = e.target && e.target.closest ? e.target.closest('.wb-cmt-toggle') : null
    if (!toggle) return
    e.preventDefault()
    var card = toggle.closest('.wb-card')
    var panel = card && card.querySelector('.wb-cmt')
    if (!panel) return
    var willShow = panel.hidden
    panel.hidden = !willShow
    toggle.setAttribute('aria-expanded', willShow ? 'true' : 'false')
    if (willShow && !panel.dataset.loaded && panel.dataset.loading !== '1') {
      loadWeiboComments(panel)
    }
  })

  // 失败提示里的「点击重试」：直接重拉，不必刷新整页
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('.wb-cmt-retry') : null
    if (!btn) return
    var panel = btn.closest('.wb-cmt')
    if (panel) loadWeiboComments(panel)
  })

  // 卡片内评论的「回复」（仅管理员可见的按钮由 JS 渲染）
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('.wb-cmt-reply-btn') : null
    if (!btn) return
    e.preventDefault()
    var panel = btn.closest('.wb-cmt')
    var form = panel && panel.querySelector('[data-role=form]')
    if (!form) return
    form.dataset.replyId = btn.getAttribute('data-reply') || ''
    var nickname = form.querySelector('[name=nickname]')
    if (nickname) nickname.required = false
    var tip = form.querySelector('.wb-cmt-tip')
    if (tip) {
      tip.innerHTML =
        '回复' + ' @' + esc(btn.getAttribute('data-name')) + ' <button type="button" class="wb-cmt-reply-cancel">' + '取消' + '</button>'
      var cancel = tip.querySelector('.wb-cmt-reply-cancel')
      if (cancel)
        cancel.addEventListener('click', function () {
          form.dataset.replyId = ''
          if (nickname) nickname.required = true
          tip.textContent = ''
        })
    }
    var ta = form.querySelector('[name=content]')
    if (ta) ta.focus()
  })

  // 卡片内评论提交（访客留言 / 管理员回复共用一个表单）
  document.addEventListener('submit', function (e) {
    var form = e.target
    if (!form || !form.classList || !form.classList.contains('wb-cmt-form')) return
    e.preventDefault()
    var panel = form.closest('.wb-cmt')
    var card = form.closest('.wb-card')
    var toggle = card && card.querySelector('.wb-cmt-toggle')
    var wbId = panel && panel.getAttribute('data-wb-cmt')
    if (!wbId) return
    var content = form.querySelector('[name=content]')
    var nickname = form.querySelector('[name=nickname]')
    var link = form.querySelector('[name=link]')
    var tip = form.querySelector('.wb-cmt-tip')
    var btn = form.querySelector('.wb-cmt-submit')
    if (!content || !content.value.trim()) return
    // 管理员表单没有昵称输入（服务端直接取作者身份），访客必须填
    if (nickname && !form.dataset.replyId && !nickname.value.trim()) return
    var qq = guestQQ(form, tip)
    if (qq === null) return
    var label = btn ? btn.textContent : ''
    if (btn) {
      btn.textContent = '发送中…'
      btn.disabled = true
    }
    postJSON('/api/public/weibo/' + encodeURIComponent(wbId) + '/comments', {
      nickname: nickname ? nickname.value.trim() : '',
      content: content.value.trim(),
      link: link ? link.value : '',
      qq: qq || undefined,
      parentId: form.dataset.replyId ? Number(form.dataset.replyId) : undefined,
    })
      .then(function (d) {
        if (qq) storeSet('cmt-qq', qq)
        if (d && d.pending) {
          if (tip) tip.textContent = '已提交，审核通过后展示'
          content.value = ''
        } else {
          content.value = ''
          form.dataset.replyId = ''
          if (tip) tip.textContent = ''
          if (nickname) nickname.required = true
          loadWeiboComments(panel)
          var count = toggle && toggle.querySelector('[data-count]')
          if (count) count.textContent = String((parseInt(count.textContent, 10) || 0) + 1)
        }
      })
      .catch(function (err) {
        if (tip) tip.textContent = (err && err.message) || '发送失败，请重试'
      })
      .finally(function () {
        if (btn) {
          btn.textContent = label
          btn.disabled = false
        }
      })
  })

  /* ---------------- 微博分享卡片：点击按需加载 /share-card.js（保持本文件极小体积） ---------------- */
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('.wb-share') : null
    if (!btn) return
    e.preventDefault()
    var card = btn.closest('.wb-card')
    if (!card || btn.dataset.busy) return
    btn.dataset.busy = '1'
    import(avUrl('/share-card.js'))
      .then(function (m) {
        return m.openShareCard(card)
      })
      .catch(function () {
        var b = btn.querySelector('b')
        if (b) {
          b.textContent = '失败'
          setTimeout(function () {
            b.textContent = '分享'
          }, 2000)
        }
      })
      .finally(function () {
        delete btn.dataset.busy
      })
  })

  /* ---------------- 文章分享（复制链接/系统分享/卡片图+二维码）：同款按需加载 ---------------- */
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('.share-btn') : null
    if (!btn) return
    e.preventDefault()
    if (btn.dataset.busy) return
    btn.dataset.busy = '1'
    import(avUrl('/share-card.js'))
      .then(function (m) {
        return m.openArticleShare(btn)
      })
      .catch(function () {
        var b = btn.querySelector('.share-label')
        if (b) {
          b.textContent = '失败'
          setTimeout(function () {
            b.textContent = '分享'
          }, 2000)
        }
      })
      .finally(function () {
        delete btn.dataset.busy
      })
  })

  /* ---------------- 微信表情面板（前台发布器 / 卡片编辑共用，ES5；表在上方 WXQ_CODES） ---------------- */
  function wxqInsertToken(ta, token) {
    if (!ta) return
    var s = ta.selectionStart == null ? ta.value.length : ta.selectionStart
    var e = ta.selectionEnd == null ? s : ta.selectionEnd
    ta.value = ta.value.slice(0, s) + token + ta.value.slice(e)
    var pos = s + token.length
    ta.focus()
    try {
      ta.setSelectionRange(pos, pos)
    } catch (err) {}
  }

  function wxqTogglePanel(btn, ta) {
    var old = document.querySelector('[data-wxq-panel]')
    if (old) {
      old.remove()
      return
    }
    if (!WXQ_CODES) return
    var names = []
    for (var k in WXQ_CODES) {
      if (Object.prototype.hasOwnProperty.call(WXQ_CODES, k)) names.push(k)
    }
    var panel = document.createElement('div')
    panel.setAttribute('data-wxq-panel', '')
    panel.setAttribute(
      'style',
      'position:absolute;z-index:80;background:#fff;border:1px solid rgba(0,0,0,.12);border-radius:12px;box-shadow:0 10px 28px rgba(0,0,0,.14);padding:8px;display:grid;grid-template-columns:repeat(8,32px);gap:2px;width:296px;max-height:216px;overflow-y:auto;'
    )
    for (var i = 0; i < names.length; i++) {
      ;(function (name) {
        var cell = document.createElement('button')
        cell.type = 'button'
        cell.title = '[' + name + ']'
        cell.setAttribute(
          'style',
          'border:none;background:none;padding:0;width:32px;height:32px;cursor:pointer;display:flex;align-items:center;justify-content:center;border-radius:6px;'
        )
        var img = document.createElement('img')
        img.src = WXQ_BASE + WXQ_CODES[name] + '.png'
        img.alt = ''
        img.loading = 'lazy'
        img.setAttribute('style', 'width:24px;height:24px;display:block;')
        cell.appendChild(img)
        cell.addEventListener('click', function (ev) {
          ev.preventDefault()
          wxqInsertToken(ta, '[' + name + ']')
        })
        panel.appendChild(cell)
      })(names[i])
    }
    var r = btn.getBoundingClientRect()
    var docW = document.documentElement.clientWidth
    panel.style.top = r.bottom + window.pageYOffset + 6 + 'px'
    panel.style.left = Math.max(8, Math.min(r.left + window.pageXOffset, docW - 306)) + 'px'
    document.body.appendChild(panel)
  }

  // 点外关闭（全局委托，一次注册）
  document.addEventListener('click', function (e) {
    var panel = document.querySelector('[data-wxq-panel]')
    if (!panel) return
    if (e.target.closest && (e.target.closest('[data-wxq-panel]') || e.target.closest('[data-wxq-btn]'))) return
    panel.remove()
  })

  // 给发布器 / 卡片编辑 / 评论表单的按钮行插入表情按钮（插入动作依赖 JS，按钮也由 JS 动态加）。
  // anchor 可选：评论 foot 是「提示语 + 发送」的 space-between 双孩子布局，把按钮插到发送前并给
  // margin-left:auto（吸走自由空间）→ 提示语居左、表情+发送右侧成组；别改回 firstChild——会把提示语挤到中间
  function wxqAttachButton(foot, ta, anchor) {
    if (!foot || foot.querySelector('[data-wxq-btn]')) return
    var btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'wb-composer-add'
    btn.textContent = '😊 表情'
    btn.setAttribute('data-wxq-btn', '')
    btn.addEventListener('click', function (e) {
      e.preventDefault()
      wxqTogglePanel(btn, ta)
    })
    if (anchor) {
      btn.style.marginLeft = 'auto'
      foot.insertBefore(btn, anchor)
    } else {
      foot.insertBefore(btn, foot.firstChild)
    }
  }

  // 评论表单表情按钮（文章评论 / 留言板 / 微博评论——/weibo 页与首页微博流共用同一套 SSR）：
  // 评论表单全是 SSR 静态 DOM，IIFE 顶层挂一次即可；按钮复用 wb-composer-add 的主题样式
  document.querySelectorAll('.cmt-form-foot').forEach(function (foot) {
    var form = foot.closest('form')
    wxqAttachButton(foot, form && form.querySelector('.cmt-textarea'), foot.querySelector('.cmt-submit'))
  })
  document.querySelectorAll('.wb-cmt-foot').forEach(function (foot) {
    var form = foot.closest('form')
    wxqAttachButton(foot, form && form.querySelector('.wb-cmt-textarea'), foot.querySelector('.wb-cmt-submit'))
  })

  /* 微博视频开播后收起 ▶ 角标（B19）：play 事件不冒泡，只能在 document 上 capture 代理 */
  document.addEventListener(
    'play',
    function (e) {
      var v = e.target
      if (!v || v.tagName !== 'VIDEO') return
      var box = v.closest ? v.closest('.wb-video') : null
      if (box) box.classList.add('is-playing')
    },
    true
  )

  /* 视频放不出来时说清「为什么」（2026-10-22 站长反馈「有的视频打不开」）：iPhone 默认录的是
     H.265 / HEVC，Chrome / 安卓大部分浏览器解不出来——表现正是时长有了、画面全黑、点了没反应。
     服务端没有转码能力，这里只负责给一句可读的原因和一条下载路（别让访客以为站坏了）。
     error 事件不冒泡，用 capture 代理；一条视频只挂一张提示（同一段可能 source / video 各报一次）。 */
  function videoUnplayable(v) {
    var box = v.closest ? v.closest('.wb-video') : null
    if (!box || box.querySelector('.wb-video-note')) return
    var err = v.error
    // 1 = 用户自己中断（换源、关页面），不是故障；2 = 网络错误，跟编码无关，别误报成「编码不支持」
    if (err && err.code === 1) return
    var src = v.currentSrc || ''
    if (!src) {
      var s = v.querySelector ? v.querySelector('source') : null
      src = s ? s.src : ''
    }
    var note = document.createElement('div')
    note.className = 'wb-video-note'
    // 提示叠在控件上方（原生控件栏在底部，别遮住播放 / 进度条）
    note.setAttribute(
      'style',
      'position:absolute;left:0;right:0;top:0;z-index:2;padding:9px 12px;background:rgba(0,0,0,.74);color:#fff;font-size:12.5px;line-height:1.55;'
    )
    note.appendChild(
      document.createTextNode(
        err && err.code === 2
          ? '视频加载失败，多半是网络问题，刷新再试一次；也可以'
          : '这条视频的编码当前浏览器放不出来（常见于 H.265 / HEVC），换用 Safari / iPhone 可正常观看，或'
      )
    )
    if (src) {
      var a = document.createElement('a')
      a.href = src
      a.setAttribute('download', '')
      a.setAttribute('target', '_blank')
      a.setAttribute('rel', 'noopener noreferrer')
      a.setAttribute('style', 'color:#fff;text-decoration:underline;')
      a.textContent = '下载到本地播放'
      note.appendChild(a)
    }
    box.appendChild(note)
  }
  document.addEventListener(
    'error',
    function (e) {
      var v = e.target
      if (!v) return
      if (v.tagName === 'SOURCE' && v.parentNode && v.parentNode.tagName === 'VIDEO') v = v.parentNode
      if (v.tagName === 'VIDEO') videoUnplayable(v)
    },
    true
  )

  /* ---------------- 前台发微博（管理员登录时微博页顶部的发布框，能力与后台发布器一致） ---------------- */
  var composerForm = document.querySelector('[data-wb-composer]')
  if (composerForm) {
    var WB_MAX_IMAGES = 9
    var WB_MAX_CHARS = 5000
    var cpText = composerForm.querySelector('.wb-composer-textarea')
    var cpTiles = composerForm.querySelector('.wb-composer-tiles')
    var cpAdd = composerForm.querySelector('.wb-composer-add')
    var cpCount = composerForm.querySelector('.wb-composer-count')
    var cpTip = composerForm.querySelector('.wb-composer-tip')
    var cpVideoBox = composerForm.querySelector('.wb-composer-video')
    var cpButtons = composerForm.querySelectorAll('.wb-composer-add, .wb-composer-draft, .wb-composer-publish')
    var cpImages = []
    var cpVideo = null // 单视频（B19）：{ url, poster, w, h } | null
    var cpVideoMeta = '' // 视频预览的小字（体积 · 时长），只用于提示语与 title
    var cpUploading = 0 // 在途上传计数（图 + 视频）：发布前必须归零，否则发布会把没传完的媒体静默丢掉
    var cpTipTimer = null

    /* ---- 引用（转发）：发布框里的引用条 ----
     * 没有发布框的页面（首页流、搜索页）点「引用」直接走链接 ?quote=<id>，服务端把引用条填好；
     * 在当前页就把卡片内容抓过来就地填，不刷新、不丢已经打了一半的草稿。 */
    var cpQuoteStrip = composerForm.querySelector('[data-quote-strip]')
    var cpQuoteId = composerForm.querySelector('[data-quote-id]')
    var cpQuoteText = composerForm.querySelector('[data-quote-text]')
    var cpQuoteMeta = composerForm.querySelector('[data-quote-meta]')

    function cpSetQuote(id, text, meta) {
      if (!cpQuoteStrip || !cpQuoteId) return
      cpQuoteId.value = id ? String(id) : ''
      if (cpQuoteText) cpQuoteText.textContent = text || ''
      if (cpQuoteMeta) cpQuoteMeta.textContent = meta || ''
      if (id) cpQuoteStrip.removeAttribute('hidden')
      else cpQuoteStrip.setAttribute('hidden', '')
    }
    function cpQuoteNow() {
      return cpQuoteId ? Number(cpQuoteId.value) || 0 : 0
    }
    if (cpQuoteStrip) {
      cpQuoteStrip.querySelector('[data-quote-del]')?.addEventListener('click', function () {
        cpSetQuote(0, '', '')
        cpMsg('已取消引用')
      })
    }
    // 卡片底栏「引用」：只在当前页有发布框时拦下链接改成就地填充
    document.addEventListener('click', function (e) {
      var act = e.target && e.target.closest ? e.target.closest('[data-wb-quote]') : null
      if (!act) return
      var card = act.closest('.wb-card')
      if (!card) return
      var el = card.querySelector('.wb-text')
      var time = card.querySelector('.wb-time')
      var imgs = card.querySelectorAll('.wb-imgs img')
      var text = el ? el.textContent.replace(/\s+/g, ' ').trim() : ''
      if (text.length > 140) text = text.slice(0, 140) + '…'
      if (!text && imgs.length) text = '（' + imgs.length + ' 张图）'
      e.preventDefault()
      cpSetQuote(act.getAttribute('data-wb-quote'), text, '引用 · ' + (time ? time.textContent.trim() : ''))
      composerForm.scrollIntoView({ behavior: 'smooth', block: 'center' })
      if (cpText) cpText.focus({ preventScroll: true })
      cpMsg('已引用这条微博，写点什么吧')
    })

    function cpMsg(msg) {
      if (!cpTip) return
      cpTip.textContent = msg || ''
      if (cpTipTimer) clearTimeout(cpTipTimer)
      if (msg) cpTipTimer = setTimeout(function () { cpTip.textContent = '' }, 4000)
    }

    function cpRender() {
      if (cpTiles) {
        cpTiles.hidden = !cpImages.length
        cpTiles.innerHTML = tileHtml(cpImages)
      }
      if (cpAdd) cpAdd.textContent = '加图（' + cpImages.length + '/' + WB_MAX_IMAGES + '）'
      if (cpCount && cpText) cpCount.textContent = cpText.value.length + ' / ' + WB_MAX_CHARS
    }

    /** 视频预览（最多一个）：媒体入口统一走「加图」按钮（图片 / 视频同一个选择器，站长 2026-10-13 拍板），
     *  这里只管预览块；单视频约束在 cpAddVideo 落点提示 */
    function cpRenderVideo() {
      if (cpVideoBox) {
        cpVideoBox.hidden = !cpVideo
        cpVideoBox.innerHTML = cpVideo ? videoTileHtml(cpVideo, cpVideoMeta) : ''
      }
    }

    /** 加视频：单视频约束 + 类型/体积前置校验（省一次 25MB 白传）+ 进度 + 封面帧（best-effort） */
    function cpAddVideo(file) {
      if (cpVideo) return cpMsg('一条微博只能带一个视频，先移除当前视频')
      if (!isVideoFile(file)) return cpMsg('只支持 MP4 / WebM 视频')
      if (file.size > VIDEO_MAX_BYTES)
        return cpMsg(('视频不能超过 25MB，当前 ') + fmtSize(file.size))
      var label = cpAdd ? cpAdd.textContent : ''
      cpUploading++
      if (cpAdd) {
        cpAdd.disabled = true
        cpAdd.textContent = ('上传视频 ') + '0%'
      }
      // 元数据先到就先显示（时长/尺寸），赶在上传完成之前给回馈
      readVideoMeta(file, function (m) {
        if (!m) return
        cpVideoMeta = fmtSize(file.size) + (fmtDuration(m.duration) ? ' · ' + fmtDuration(m.duration) : '')
        if (cpVideo && !cpVideo.w) {
          cpVideo.w = m.w
          cpVideo.h = m.h
        }
        cpRenderVideo()
        cpMsg(('已加视频 · ') + cpVideoMeta)
      })
      uploadVideo(file, function (pct) {
        if (cpAdd) cpAdd.textContent = ('上传视频 ') + pct + '%'
      })
        .then(function (up) {
          cpVideo = { url: up.url, poster: '', w: 0, h: 0 }
          if (!cpVideoMeta) cpVideoMeta = fmtSize(file.size)
          cpRenderVideo()
          // HEVC（iPhone 默认的高效格式）只在部分浏览器能放：如实提示，让站长自己决定要不要换格式
          if (up.hevc) cpMsg('HEVC 高效格式：Chrome / 安卓大部分浏览器放不出来（iPhone / Mac 可以，要全平台可播就导出 H.264 的 MP4）')
          // 封面帧慢一步补传：拿不到就保持无封面（卡片照常播放），不拖慢发布
          grabVideoPoster(file, function (shot) {
            if (!shot || !cpVideo || cpVideo.url !== up.url) return
            uploadImage(new File([shot.blob], 'poster.jpg', { type: 'image/jpeg' }))
              .then(function (poster) {
                if (!cpVideo || cpVideo.url !== up.url) return
                cpVideo.poster = poster
                if (!cpVideo.w) {
                  cpVideo.w = shot.w
                  cpVideo.h = shot.h
                }
                cpRenderVideo()
              })
              .catch(function () {
                /* 封面帧失败不算错误：卡片退化成无封面，视频照常可播 */
              })
          })
        })
        .catch(function (err) {
          cpMsg((err && err.message) || '上传失败')
        })
        .finally(function () {
          cpUploading--
          if (cpAdd) cpAdd.textContent = label
          cpRenderVideo()
        })
    }

    if (cpTiles) {
      cpTiles.addEventListener('click', function (e) {
        var del = e.target && e.target.closest ? e.target.closest('.wb-composer-tile-del') : null
        if (!del) return
        cpImages.splice(Number(del.getAttribute('data-i')), 1)
        cpRender()
      })
    }
    if (cpText) cpText.addEventListener('input', cpRender)

    function cpAddFiles(fileList) {
      var all = Array.prototype.slice.call(fileList || [])
      // 拖拽 / 粘贴不看 accept，视频文件会直接落到这里：先分流到视频通道（同后台 addMediaFiles 口径）
      var vids = all.filter(isVideoFile)
      if (vids.length) cpAddVideo(vids[0])
      var imgs = all.filter(function (f) { return /^image\//.test(f.type) })
      if (!imgs.length) {
        if (all.length && !vids.length) cpMsg('只支持 JPG / PNG / WebP / GIF 图片')
        return
      }
      var room = WB_MAX_IMAGES - cpImages.length
      if (room <= 0) {
        cpMsg('最多 ' + WB_MAX_IMAGES + ' 张图')
        return
      }
      if (imgs.length > room) cpMsg('最多 ' + WB_MAX_IMAGES + ' 张图，多出的已忽略')
      var label = cpAdd ? cpAdd.textContent : ''
      if (cpAdd) cpAdd.disabled = true
      var chain = Promise.resolve()
      imgs.slice(0, room).forEach(function (f) {
        chain = chain.then(function () {
          cpUploading++
          if (cpAdd) cpAdd.textContent = ('上传中 ') + f.name.slice(0, 12) + '…'
          return uploadCompressed(f)
            .then(function (url) {
              cpImages.push(url)
              cpRender()
            })
            .finally(function () {
              cpUploading--
            })
        })
      })
      chain
        .catch(function (err) {
          cpMsg((err && err.message) || '上传失败')
        })
        .finally(function () {
          if (cpAdd) {
            cpAdd.disabled = false
            cpAdd.textContent = label
          }
          cpRender()
        })
    }

    if (cpAdd) {
      cpAdd.addEventListener('click', function () {
        // 图片与视频共用一个入口：多选时视频只取第一个（一条微博最多 1 个视频），其余按图片走。
        // accept 里写 video/*（不是枚举 mp4/webm）——iOS 图库按 accept 过滤，列窄了 iPhone 拍的 .mov 一个都不显示
        pickFiles({ accept: 'image/jpeg,image/png,image/webp,image/gif,' + VIDEO_ACCEPT, multiple: true }, function (files) {
          cpAddFiles(files)
        })
      })
    }

    if (cpVideoBox) {
      cpVideoBox.addEventListener('click', function (e) {
        var del = e.target && e.target.closest ? e.target.closest('[data-video-del]') : null
        if (!del) return
        cpVideo = null
        cpVideoMeta = ''
        cpRenderVideo()
        cpMsg('已移除视频')
      })
    }

    wxqAttachButton(composerForm.querySelector('.wb-composer-foot'), cpText)

    // 粘贴图片：光标在发布框内 ⌘/Ctrl+V 即上传（纯文本粘贴不受影响）
    composerForm.addEventListener('paste', function (e) {
      var files = Array.prototype.slice.call((e.clipboardData && e.clipboardData.files) || [])
      if (!files.length) return
      e.preventDefault()
      cpAddFiles(files)
    })
    // 拖拽上传：整个页面都是投放区（原先只认发布框那一小块，拖偏一点浏览器会直接打开视频、把写了一半的草稿顶掉）
    // 拖文本仍是浏览器默认行为——只拦截带 Files 的拖拽
    // 整页投放遮罩：CSS 默认 display:none，只有拖入带 Files 的内容（dragenter / dragover）才加 is-on 显示。
    // 不要改成创建时就可见再靠属性藏——2026-12-30 线上事故：漏设初始隐藏后一进微博页就一直盖着「松开即可上传」
    var cpDropMask = document.createElement('div')
    cpDropMask.className = 'wb-drop-mask'
    cpDropMask.setAttribute('aria-hidden', 'true')
    cpDropMask.innerHTML =
      '<div class="wb-drop-card"><div class="wb-drop-title">松开即可上传</div>' +
      '<div class="wb-drop-sub">视频 / 图片会添加到上方微博发布框</div></div>'
    document.body.appendChild(cpDropMask)
    var cpDropDepth = 0
    // 不用展开语法 / Array.prototype.includes 读 dataTransfer.types：Safari 的 DOMStringList 不保证可迭代
    function cpHasDraggedFiles(e) {
      var types = e.dataTransfer && e.dataTransfer.types
      if (!types) return false
      for (var i = 0; i < types.length; i++) if (types[i] === 'Files') return true
      return false
    }
    function cpDropFiles(e) {
      var list = e.dataTransfer && e.dataTransfer.files
      var out = []
      if (list) for (var i = 0; i < list.length; i++) out.push(list[i])
      return out
    }
    function cpResetDropUi() {
      cpDropDepth = 0
      cpDropMask.classList.remove('is-on')
      composerForm.classList.remove('is-dragover')
    }
    // 拖出浏览器窗口时 relatedTarget 为空（部分浏览器坐标为 0,0）：直接整体收起，免得 depth 归不了零把遮罩钉在页面上
    function cpLeftWindow(e) {
      return !e.relatedTarget || (e.clientX <= 0 && e.clientY <= 0)
    }
    document.addEventListener('dragenter', function (e) {
      if (!cpHasDraggedFiles(e)) return
      e.preventDefault()
      cpDropDepth++
      cpDropMask.classList.add('is-on')
      composerForm.classList.add('is-dragover')
    })
    document.addEventListener('dragover', function (e) {
      if (!cpHasDraggedFiles(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      cpDropMask.classList.add('is-on')
      composerForm.classList.add('is-dragover')
    })
    document.addEventListener('dragleave', function (e) {
      if (cpDropDepth <= 0) return
      if (cpLeftWindow(e)) return cpResetDropUi()
      cpDropDepth--
      if (cpDropDepth === 0) {
        cpDropMask.classList.remove('is-on')
        composerForm.classList.remove('is-dragover')
      }
    })
    // 拖拽被 Esc 取消 / 窗口失焦：兜底收起，不让遮罩残留
    window.addEventListener('blur', cpResetDropUi)
    document.addEventListener('drop', function (e) {
      var files = cpDropFiles(e)
      if (!files.length) return cpResetDropUi()
      e.preventDefault()
      cpResetDropUi()
      if (composerForm.scrollIntoView) composerForm.scrollIntoView({ behavior: 'smooth', block: 'center' })
      cpAddFiles(files)
    })

    function cpPublish(status) {
      if (cpUploading > 0) return cpMsg('还有图片/视频在上传中，等一下再发')
      var content = cpText ? cpText.value.trim() : ''
      var quoteId = cpQuoteNow()
      // 只引用不写字也是合法微博（纯转发）：引用本身算「有东西」
      if (!content && !cpImages.length && !cpVideo && !quoteId) {
        cpMsg('写点什么，或者配张图 / 加段视频吧')
        return
      }
      cpButtons.forEach(function (b) { b.disabled = true })
      postJSON('/api/admin/weibo', { content: content, images: cpImages, video: cpVideo, status: status, quoteId: quoteId })
        .then(function () {
          if (status === 'published') {
            reloadFresh()
            return
          }
          if (cpText) cpText.value = ''
          cpImages = []
          cpVideo = null
          cpVideoMeta = ''
          cpSetQuote(0, '', '')
          cpRender()
          cpRenderVideo()
          cpMsg('草稿已保存，到后台「微博」页可继续编辑')
        })
        .catch(function (err) {
          cpMsg((err && err.message) || ('发布失败，请重试'))
        })
        .finally(function () {
          cpButtons.forEach(function (b) { b.disabled = false })
          // 视频按钮的禁用态由「是否已有视频」决定，统一交回 cpRenderVideo 还原
          cpRenderVideo()
        })
    }
    var cpPub = composerForm.querySelector('.wb-composer-publish')
    var cpDraft = composerForm.querySelector('.wb-composer-draft')
    if (cpPub) cpPub.addEventListener('click', function () { cpPublish('published') })
    if (cpDraft) cpDraft.addEventListener('click', function () { cpPublish('draft') })
    cpRender()
    cpRenderVideo()
  }

  /* ---------------- 微博卡管理（管理员登录时卡片上的 编辑 / 置顶 / 删除） ----------------
   * 按钮由服务端只对登录管理员渲染（weiboCards 的 adminName 参数），这里只负责交互；
   * 写操作直接复用后台 /api/admin/weibo* 端点（session 鉴权），访客无按钮也无入口。
   */
  ;(function () {
    var WB_MAX_IMAGES = 9
    var WB_MAX_CHARS = 5000
    // 与后端 weiboTextHtml（src/render.ts）/ utils.ts WEIBO_TOPIC_RE 三处同口径：URL 与 #话题
    // 单次扫描二选一（先转链接再扫话题会把 href 里的 #fragment 误判成话题），URL 不吞 CJK 与
    // 全角标点；话题名汉字后可跟、ASCII 字母数字防误判（C#）、句读（，。！？等）即停。
    // 用捕获组消费「# 前的字符」代替 lookbehind——Safari ≤ 16.3 不支持 lookbehind，
    // 正则字面量在解析期就抛 SyntaxError，会让整个 site.js 瘫掉（匹配语义与服务端一致）
    var WB_TEXT_RE = /(https?:\/\/[^\s<>"'\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+)|((^|[^A-Za-z0-9#])(#[^\s#&<>"'，。！？；：、…~～,.!?;:]{1,24}(?:#|(?=[\s，。！？；：、…~～,.!?;:])|$)))/gu

    // 与 src/outlink.ts 的 TRUSTED_OUT_DOMAINS 手工同步：前四项是站长自有域名，其余主流大站；
    // 白名单外域包 /go 中间页（外链提醒 + 免责声明），同源与白名单直出
    var TRUSTED_OUT = ['bloghao.com', 'xiaowuleyi.com', 'habfut.com', 'btchao.com', 'apple.com', 'icloud.com', 'google.com', 'youtube.com', 'android.com', 'microsoft.com', 'live.com', 'office.com', 'bing.com', 'github.com', 'gitlab.com', 'stackoverflow.com', 'npmjs.com', 'wikipedia.org', 'wikimedia.org', 'mozilla.org', 'cloudflare.com', 'amazon.com', 'x.com', 'twitter.com', 'twimg.com', 'facebook.com', 'instagram.com', 'threads.net', 'linkedin.com', 'reddit.com', 'pinterest.com', 'tiktok.com', 'telegram.org', 't.me', 'discord.com', 'medium.com', 'substack.com', 'openai.com', 'anthropic.com', 'huggingface.co', 'weibo.com', 'weibo.cn', 'sina.com.cn', 'baidu.com', 'zhihu.com', 'bilibili.com', 'b23.tv', 'qq.com', 'tencent.com', '163.com', '126.com', 'netease.com', 'jd.com', 'taobao.com', 'tmall.com', 'alipay.com', 'aliyun.com', 'alibaba.com', 'douyin.com', 'kuaishou.com', 'xiaohongshu.com', 'sohu.com', 'csdn.net', 'juejin.cn', 'cnblogs.com', 'segmentfault.com', 'v2ex.com', 'gitee.com', 'oschina.net', 'jianshu.com', 'sspai.com', 'ithome.com', '36kr.com', 'mi.com', 'xiaomi.com', 'huawei.com']

    function trustedOutHost(host) {
      var h = String(host || '').toLowerCase().replace(/\.+$/, '')
      if (!h) return false
      for (var i = 0; i < TRUSTED_OUT.length; i++) {
        var d = TRUSTED_OUT[i]
        if (h === d || h.slice(-(d.length + 1)) === '.' + d) return true
      }
      return false
    }

    // 与后端 outHref 同口径（超长 URL 不包，防撑爆请求行）
    function outHrefJs(url) {
      try {
        var u = new URL(url)
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return url
        if (u.origin === location.origin) return url
        if (trustedOutHost(u.hostname)) return url
        if (url.length > 1000) return url
        return '/go?u=' + encodeURIComponent(u.href)
      } catch (e) {
        return url
      }
    }

    // 与后端 trimUrlTail 同口径：链接尾部标点留在链接外，括号配对时保留
    function trimUrlTailJs(u) {
      var s = u
      while (s.length > 1) {
        var last = s.charAt(s.length - 1)
        if (last === ')') {
          var opens = (s.match(/\(/g) || []).length
          if ((s.match(/\)/g) || []).length > opens) {
            s = s.slice(0, -1)
            continue
          }
          break
        }
        if (".,;:!?>'、。，；：！？）】」』》›»…·".indexOf(last) !== -1) {
          s = s.slice(0, -1)
          continue
        }
        break
      }
      return s
    }

    function wbTextHtml(content) {
      var out = ''
      var last = 0
      var text = String(content == null ? '' : content)
      var m
      WB_TEXT_RE.lastIndex = 0
      while ((m = WB_TEXT_RE.exec(text))) {
        out += wxqReplace(esc(text.slice(last, m.index)))
        last = m.index + m[0].length
        if (m[1]) {
          var url = trimUrlTailJs(m[1])
          out +=
            '<a class="wb-link" href="' + esc(outHrefJs(url)) + '" target="_blank" rel="noopener noreferrer">' +
            esc(url) + '</a>' + wxqReplace(esc(m[0].slice(url.length)))
        } else {
          var lead = m[3] || ''
          var tag = m[4]
          var name = tag.replace(/^#/, '').replace(/#$/, '')
          out += esc(lead)
          if (!name) out += wxqReplace(esc(tag))
          else out += '<a class="wb-topic" href="/weibo?topic=' + encodeURIComponent(name) + '">' + esc(tag) + '</a>'
        }
      }
      out += wxqReplace(esc(text.slice(last)))
      return out
    }

    // 图片网格 class 与后端 weiboImageGrid 同口径：1 张大图，2/4 张两列，其余三列
    function imgsClass(n) {
      return 'wb-imgs ' + (n === 1 ? 'wb-imgs-1' : n === 2 || n === 4 ? 'wb-imgs-2' : 'wb-imgs-3')
    }

    // 视频块与后端 render.ts weiboVideoHtml 同口径（单行输出、占位比例、封面帧、无封面时的 ▶ 角标）；
    // 编辑保存后就地重渲染用它，改动必须与服务端同步（tests/weibo-admin.test.ts 有逐字节镜像守卫）
    function wbVideoHtmlJs(v) {
      if (!v || !v.url) return ''
      var portrait = v.w > 0 && v.h > 0 && v.h > v.w
      var ratio = v.w > 0 && v.h > 0 ? ' style="aspect-ratio:' + v.w + '/' + v.h + '"' : ''
      var poster = v.poster ? ' poster="' + esc(v.poster) + '"' : ''
      var badge = v.poster ? '' : '<span class="wb-video-badge" aria-hidden="true"></span>'
      var mime = /\.webm(\?|#|$)/i.test(v.url) ? 'video/webm' : 'video/mp4'
      var src = esc(v.url)
      return (
        '<div class="wb-video' + (portrait ? ' is-portrait' : '') + (v.poster ? '' : ' is-plain') + '">' +
        '<video controls playsinline preload="metadata"' + poster + ratio + '>' +
        '<source src="' + src + '" type="' + mime + '">' +
        '<a class="wb-video-fallback" href="' + src + '" target="_blank" rel="noopener noreferrer">' + '视频' + '</a>' +
        '</video>' + badge + '</div>'
      )
    }

    // 失败反馈：按钮文字短暂变成错误信息再还原（前台无全局 toast，评论/发布器同样是行内提示）
    function flashBtn(btn, msg) {
      if (!btn) return
      var old = btn.textContent
      btn.textContent = msg
      btn.disabled = true
      setTimeout(function () {
        btn.textContent = old
        btn.disabled = false
      }, 3000)
    }

    // 同步置顶状态到卡片：is-pinned 类、头部「置顶」标签、按钮文案；成功后恢复按钮可点
    function setPinned(card, pinned) {
      card.classList.toggle('is-pinned', pinned)
      var head = card.querySelector('.wb-head')
      var pin = head && head.querySelector('.wb-pin')
      if (pinned && !pin && head) {
        pin = document.createElement('span')
        pin.className = 'wb-pin'
        pin.textContent = '置顶'
        head.appendChild(pin)
      }
      if (!pinned && pin) pin.remove()
      var btn = card.querySelector('[data-wb-act="pin"]')
      if (btn) {
        btn.textContent = pinned ? '取消置顶' : '置顶'
        btn.disabled = false
      }
    }

    function enterEdit(card, id) {
      if (card.querySelector('[data-wb-edit]')) return
      var textEl = card.querySelector('.wb-text')
      var imgsEl = card.querySelector('.wb-imgs')
      var videoEl = card.querySelector('.wb-video')
      var foot = card.querySelector('.wb-foot')
      var admin = card.querySelector('.wb-admin')
      // 用内联 display 而非 hidden 属性：主题 CSS 里 .wb-imgs / .wb-video 常设 display，会盖掉 [hidden]
      if (admin) admin.style.display = 'none'
      if (textEl) textEl.style.display = 'none'
      if (imgsEl) imgsEl.style.display = 'none'
      if (videoEl) videoEl.style.display = 'none'

      var form = document.createElement('form')
      form.className = 'wb-edit'
      form.setAttribute('data-wb-edit', '')
      form.innerHTML =
        '<textarea class="wb-composer-textarea" name="content" maxlength="5000" rows="5" placeholder="' + '说点什么…' + '"></textarea>' +
        '<div class="wb-composer-tiles" hidden></div>' +
        '<div class="wb-composer-video" hidden></div>' +
        '<div class="wb-composer-foot">' +
        '<button type="button" class="wb-composer-add" title="' + '图片 / 视频，一条微博最多 1 个视频' + '">' + ('加图（0/' + WB_MAX_IMAGES + '）') + '</button>' +
        '<span class="wb-composer-count">0 / ' + WB_MAX_CHARS + '</span>' +
        '<span class="wb-composer-tip" aria-live="polite"></span>' +
        '<button type="button" class="wb-composer-draft" data-wb-edit-cancel>' + '取消' + '</button>' +
        '<button type="button" class="wb-composer-publish" data-wb-edit-save>' + '保存' + '</button>' +
        '</div>'
      form.addEventListener('submit', function (e) { e.preventDefault() })
      if (foot) card.insertBefore(form, foot)
      else card.appendChild(form)

      wxqAttachButton(form.querySelector('.wb-composer-foot'), form.querySelector('textarea'))
      var ta = form.querySelector('textarea')
      var tiles = form.querySelector('.wb-composer-tiles')
      // 收紧选择器：表情按钮（wxqAttachButton 插的，带 data-wxq-btn）也带 .wb-composer-add 类，
      // 裸 querySelector 会取到它——「加图」标签会被刷到表情按钮上、点它还会弹出选图器（HEAD 上就有的老 bug）
      var addBtn = form.querySelector('.wb-composer-add:not([data-wxq-btn])')
      var countEl = form.querySelector('.wb-composer-count')
      var tipEl = form.querySelector('.wb-composer-tip')
      var saveBtn = form.querySelector('[data-wb-edit-save]')
      var cancelBtn = form.querySelector('[data-wb-edit-cancel]')
      var videoBox = form.querySelector('.wb-composer-video')
      var images = []
      var video = null // 单视频（B19）：{ url, poster, w, h } | null
      var videoMeta = ''
      var uploading = 0 // 与顶部发布框同口径：保存前必须等在途上传归零
      var tipTimer = null

      function tip(msg) {
        if (!tipEl) return
        tipEl.textContent = msg || ''
        if (tipTimer) clearTimeout(tipTimer)
        if (msg) tipTimer = setTimeout(function () { tipEl.textContent = '' }, 4000)
      }
      function renderTiles() {
        tiles.hidden = !images.length
        tiles.innerHTML = tileHtml(images)
        addBtn.textContent = '加图（' + images.length + '/' + WB_MAX_IMAGES + '）'
        countEl.textContent = ta.value.length + ' / ' + WB_MAX_CHARS
      }

      /** 视频预览（最多一个）：媒体入口统一走「加图」按钮（与顶部发布器同口径） */
      function renderVideo() {
        videoBox.hidden = !video
        videoBox.innerHTML = video ? videoTileHtml(video, videoMeta) : ''
      }

      /** 加视频：类型 / 体积前置校验 + 进度 + 封面帧（best-effort）；与顶部发布器同一套流程 */
      function addVideoFile(file) {
        if (video) return tip('一条微博只能带一个视频，先移除当前视频')
        if (!isVideoFile(file)) return tip('只支持 MP4 / WebM 视频')
        if (file.size > VIDEO_MAX_BYTES)
          return tip(('视频不能超过 25MB，当前 ') + fmtSize(file.size))
        var label = addBtn.textContent
        uploading++
        addBtn.disabled = true
        addBtn.textContent = ('上传视频 ') + '0%'
        readVideoMeta(file, function (m) {
          if (!m) return
          videoMeta = fmtSize(file.size) + (fmtDuration(m.duration) ? ' · ' + fmtDuration(m.duration) : '')
          if (video && !video.w) {
            video.w = m.w
            video.h = m.h
          }
          renderVideo()
          tip(('已加视频 · ') + videoMeta)
        })
        uploadVideo(file, function (pct) {
          addBtn.textContent = ('上传视频 ') + pct + '%'
        })
          .then(function (up) {
            video = { url: up.url, poster: '', w: 0, h: 0 }
            if (!videoMeta) videoMeta = fmtSize(file.size)
            renderVideo()
            if (up.hevc) tip('HEVC 高效格式：Chrome / 安卓大部分浏览器放不出来（iPhone / Mac 可以，要全平台可播就导出 H.264 的 MP4）')
            grabVideoPoster(file, function (shot) {
              if (!shot || !video || video.url !== up.url) return
              uploadImage(new File([shot.blob], 'poster.jpg', { type: 'image/jpeg' }))
                .then(function (poster) {
                  if (!video || video.url !== up.url) return
                  video.poster = poster
                  if (!video.w) {
                    video.w = shot.w
                    video.h = shot.h
                  }
                  renderVideo()
                })
                .catch(function () {
                  /* 封面帧失败不算错误：卡片退化成无封面，视频照常可播 */
                })
            })
          })
          .catch(function (err) {
            tip((err && err.message) || '上传失败')
          })
          .finally(function () {
            uploading--
            addBtn.textContent = label
            renderVideo()
          })
      }

      ta.addEventListener('input', renderTiles)
      tiles.addEventListener('click', function (e) {
        var del = e.target && e.target.closest ? e.target.closest('.wb-composer-tile-del') : null
        if (!del) return
        images.splice(Number(del.getAttribute('data-i')), 1)
        renderTiles()
      })
      videoBox.addEventListener('click', function (e) {
        var del = e.target && e.target.closest ? e.target.closest('[data-video-del]') : null
        if (!del) return
        video = null
        videoMeta = ''
        renderVideo()
        tip('已移除视频')
      })

      function addFiles(fileList) {
        var all = [].slice.call(fileList || [])
        // 拖拽 / 粘贴不看 accept：视频走视频通道（一条微博一个视频），其余按图片处理
        var vids = all.filter(isVideoFile)
        if (vids.length) addVideoFile(vids[0])
        var imgs = all.filter(function (f) { return /^image\//.test(f.type) })
        if (!imgs.length) return
        var room = WB_MAX_IMAGES - images.length
        if (room <= 0) return tip('最多 ' + WB_MAX_IMAGES + ' 张图')
        var label = addBtn.textContent
        addBtn.disabled = true
        var chain = Promise.resolve()
        imgs.slice(0, room).forEach(function (f) {
          chain = chain.then(function () {
            uploading++
            addBtn.textContent = ('上传中 ') + f.name.slice(0, 12) + '…'
            return uploadCompressed(f)
              .then(function (url) {
                images.push(url)
                renderTiles()
              })
              .finally(function () {
                uploading--
              })
          })
        })
        chain
          .catch(function (err) { tip((err && err.message) || '上传失败') })
          .finally(function () {
            addBtn.disabled = false
            addBtn.textContent = label
            renderTiles()
          })
      }
      addBtn.addEventListener('click', function () {
        // 图片与视频共用一个入口（与顶部发布器同口径）；addFiles 内部把视频分流到视频通道
        pickFiles({ accept: 'image/jpeg,image/png,image/webp,image/gif,' + VIDEO_ACCEPT, multiple: true }, function (files) {
          addFiles(files)
        })
      })
      // 粘贴 / 拖拽加图，与顶部发布框同款
      form.addEventListener('paste', function (e) {
        var files = [].slice.call((e.clipboardData && e.clipboardData.files) || [])
        if (!files.length) return
        e.preventDefault()
        addFiles(files)
      })
      form.addEventListener('dragover', function (e) {
        var types = e.dataTransfer && e.dataTransfer.types
        if (!types || !Array.prototype.includes.call(types, 'Files')) return
        e.preventDefault()
      })
      form.addEventListener('drop', function (e) {
        var files = [].slice.call((e.dataTransfer && e.dataTransfer.files) || [])
        if (!files.length) return
        e.preventDefault()
        addFiles(files)
      })

      function leaveEdit() {
        form.remove()
        if (textEl) textEl.style.display = ''
        if (imgsEl) imgsEl.style.display = ''
        if (videoEl) videoEl.style.display = ''
        if (admin) admin.style.display = ''
      }
      cancelBtn.addEventListener('click', leaveEdit)

      saveBtn.addEventListener('click', function () {
        if (uploading > 0) return tip('还有图片/视频在上传中，等一下再保存')
        var content = ta.value.trim()
        if (!content && !images.length && !video) return tip('写点什么，或者配张图 / 加段视频吧')
        saveBtn.textContent = '保存中…'
        saveBtn.disabled = true
        cancelBtn.disabled = true
        // 全量更新：images 必须回传，video 显式回传（null = 清除），不然配图 / 视频会被清空
        fetch('/api/admin/weibo/' + encodeURIComponent(id), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: content, images: images, video: video, status: 'published' }),
        })
          .then(function (r) {
            return r.json().then(function (d) {
              if (!r.ok) throw new Error((d && d.error) || '保存失败')
              // 就地更新正文与配图（渲染与后端 weiboTextHtml / weiboImageGrid 同口径）
              if (content) {
                if (!textEl) {
                  textEl = document.createElement('div')
                  textEl.className = 'wb-text'
                  card.insertBefore(textEl, form)
                }
                textEl.innerHTML = wbTextHtml(content)
                textEl.style.display = ''
              } else if (textEl) {
                textEl.remove()
                textEl = null
              }
              if (images.length) {
                if (!imgsEl) {
                  imgsEl = document.createElement('div')
                  card.insertBefore(imgsEl, form)
                }
                imgsEl.className = imgsClass(images.length)
                imgsEl.innerHTML = images
                  .map(function (u) { return '<img src="' + esc(u) + '" loading="lazy" alt="">' })
                  .join('')
                imgsEl.style.display = ''
              } else if (imgsEl) {
                imgsEl.remove()
                imgsEl = null
              }
              if (video) {
                var vHtml = wbVideoHtmlJs(video)
                if (videoEl) {
                  videoEl.outerHTML = vHtml
                } else {
                  var holder = document.createElement('div')
                  holder.innerHTML = vHtml
                  card.insertBefore(holder.firstChild, imgsEl || form)
                }
                videoEl = card.querySelector('.wb-video')
              } else if (videoEl) {
                videoEl.remove()
                videoEl = null
              }
              // 正文/配图刚被就地改过：长文折叠要重新量一遍（改长了得补「显示全文」，
              // 改短了得把按钮收掉，正文被清空时还得摘掉孤零零的折叠容器）。
              // 折叠 IIFE 在文件更后面，靠事件解耦，别在这里直接引用它的闭包
              document.dispatchEvent(new CustomEvent('xw:wb-card-sync', { detail: card }))
              leaveEdit()
            })
          })
          .catch(function (err) {
            tip((err && err.message) || '保存失败，请重试')
            saveBtn.textContent = '保存'
            saveBtn.disabled = false
            cancelBtn.disabled = false
          })
      })

      // 取原稿（正文要未转义原文，DOM 里的渲染文本反解不可靠）；失败留在编辑态提示，可取消重进。
      // 原稿加载完成前禁用保存：PUT 是全量更新，加载失败时保存会用空正文/空配图覆盖原稿
      saveBtn.disabled = true
      ta.disabled = true
      renderTiles()
      getJSON('/api/admin/weibo/' + encodeURIComponent(id))
        .then(function (d) {
          ta.value = (d.weibo && d.weibo.content) || ''
          images = ((d.weibo && d.weibo.imageList) || []).slice(0, WB_MAX_IMAGES)
          video = (d.weibo && d.weibo.videoView) || null
          videoMeta = ''
          ta.disabled = false
          saveBtn.disabled = false
          renderTiles()
          renderVideo()
          // 引用在就地编辑里是只读的：PUT 不带 quoteId = 服务端保留原值（src/api.ts readQuoteIdField），
          // 这里只把「还引用着一条」说出来，免得以为编辑一下就丢了。要换/取消引用去后台
          var qv = d.weibo && d.weibo.quoteView
          if (qv && !form.querySelector('[data-wb-edit-quote]')) {
            var qtip = document.createElement('div')
            qtip.className = 'wb-quote-strip-meta'
            qtip.setAttribute('data-wb-edit-quote', '')
            qtip.textContent = qv.gone
              ? '引用 #' + qv.id + '（原微博已不可见，保存后仍保留引用）'
              : '引用 #' + qv.id + '（保存后保留；要换或取消请到后台改）'
            form.insertBefore(qtip, tiles)
          }
          ta.focus()
        })
        .catch(function (err) {
          ta.disabled = false
          tip((err && err.message) || '加载失败，请取消后重新进编辑')
        })
    }

    document.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.wb-admin-btn') : null
      if (!btn) return
      var admin = btn.closest('.wb-admin')
      var card = btn.closest('.wb-card')
      if (!admin || !card) return
      var id = admin.getAttribute('data-wb-admin')
      var act = btn.getAttribute('data-wb-act')
      if (act === 'edit') {
        enterEdit(card, id)
      } else if (act === 'pin') {
        var pinned = !card.classList.contains('is-pinned')
        btn.disabled = true
        postJSON('/api/admin/weibo/' + encodeURIComponent(id) + '/pin', { pinned: pinned })
          .then(function () {
            setPinned(card, pinned)
            // 置顶后挪到列表最前（服务端 pinnedFirst 排序，与刷新后的顺序一致）
            if (pinned && card.parentNode && card.parentNode.firstElementChild !== card) {
              card.parentNode.insertBefore(card, card.parentNode.firstElementChild)
            }
          })
          .catch(function (err) {
            flashBtn(btn, (err && err.message) || '操作失败')
          })
      } else if (act === 'del') {
        // 软删进回收站（后台可恢复，30 天后自动彻底清除）；前台无恢复入口，去后台「回收站」页操作
        if (!confirm('确定删除这条微博？将移入后台回收站，30 天内可恢复。')) return
        btn.textContent = '删除中…'
        btn.disabled = true
        fetch('/api/admin/weibo/' + encodeURIComponent(id), { method: 'DELETE' })
          .then(function (r) {
            return r.json().then(function (d) {
              if (!r.ok) throw new Error((d && d.error) || '删除失败')
              card.style.transition = 'opacity .25s ease'
              card.style.opacity = '0'
              setTimeout(function () { card.remove() }, 260)
            })
          })
          .catch(function (err) {
            flashBtn(btn, (err && err.message) || '删除失败')
          })
      }
    })
  })()

  /* ---------------- 友链申请收录（/links 页表单） ---------------- */
  document.addEventListener('submit', function (e) {
    var form = e.target
    if (!form || !form.classList || !form.classList.contains('fl-form')) return
    e.preventDefault()
    var name = form.querySelector('[name=name]')
    var url = form.querySelector('[name=url]')
    var desc = form.querySelector('[name=description]')
    var link = form.querySelector('[name=link]')
    var tip = form.querySelector('.fl-tip')
    var btn = form.querySelector('.fl-submit')
    if (!name.value.trim() || !url.value.trim()) return
    var label = btn.textContent
    btn.textContent = '提交中…'
    btn.disabled = true
    postJSON('/api/public/links/apply', {
      name: name.value.trim(),
      url: url.value.trim(),
      description: desc ? desc.value.trim() : '',
      link: link ? link.value : '',
    })
      .then(function () {
        name.value = ''
        url.value = ''
        if (desc) desc.value = ''
        if (tip) tip.textContent = '已提交，站长审核通过后就会展示在这里 🎉'
      })
      .catch(function (err) {
        if (tip) tip.textContent = (err && err.message) || '提交失败，请重试'
      })
      .finally(function () {
        btn.textContent = label
        btn.disabled = false
      })
  })

  /* ---------------- 微信同款读者交互件：底部操作面板 + 轻提示 + 正文缩放 + 右上角「…」 ----------------
   * 全部客户端注入（归宿①，不给七主题加样式负担）；样式一次性注入 <style>（CSP style-src 允许内联）。
   * 三类消费者：正文页右上角「…」聚合菜单、灯箱长按菜单、正文缩放（C11 阅读偏好）。
   * 面板配色中性白/深（微信 action sheet 同款），按主题底色亮度自动选深浅，不引主题变量名。 */
  var XW_UI_CSS = [
    '.xw-toast{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:100002;',
    'max-width:74vw;padding:10px 18px;border-radius:8px;background:rgba(0,0,0,.78);color:#fff;',
    'font-size:14px;line-height:1.5;text-align:center;opacity:0;pointer-events:none;transition:opacity .2s ease;',
    'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}',
    '.xw-toast.is-on{opacity:1}',
    '.xw-sheet-ov{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.45);opacity:0;transition:opacity .2s ease}',
    '.xw-sheet-ov.is-on{opacity:1}',
    '.xw-sheet{position:fixed;left:0;right:0;bottom:0;z-index:100001;padding:0 10px calc(10px + env(safe-area-inset-bottom));',
    'transform:translateY(102%);transition:transform .26s cubic-bezier(.22,.61,.36,1);',
    'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}',
    '.xw-sheet.is-open{transform:translateY(0)}',
    '.xw-sheet-card{background:#fff;border-radius:14px;overflow:hidden}',
    '.xw-sheet-cancel{display:flex;align-items:center;justify-content:center;margin-top:8px;padding:15px;',
    'background:#fff;border-radius:14px;font-size:16px;color:#1a1a1a;cursor:pointer;-webkit-tap-highlight-color:transparent}',
    '.xw-sheet-row{display:flex;align-items:center;gap:12px;padding:15px 18px;font-size:16px;color:#1a1a1a;',
    'cursor:pointer;outline:none;-webkit-tap-highlight-color:transparent}',
    '.xw-sheet-row+.xw-sheet-row{border-top:1px solid #ededed}',
    '.xw-sheet-row:active,.xw-sheet-cancel:active{background:#f5f5f5}',
    '.xw-sheet-ic{display:inline-flex;flex:0 0 22px;color:#576b95}',
    '.xw-fs-seg{display:flex;gap:8px;margin-left:auto}',
    '.xw-fs-btn{min-width:48px;padding:6px 10px;margin:0;border:none;border-radius:8px;background:#f2f2f2;color:#333;',
    'font-size:14px;line-height:1.4;cursor:pointer;-webkit-tap-highlight-color:transparent}',
    '.xw-fs-btn.is-on{background:#07c160;color:#fff}',
    '.xw-sheet[data-dark="1"] .xw-sheet-card,.xw-sheet[data-dark="1"] .xw-sheet-cancel{background:#1f1f1f}',
    '.xw-sheet[data-dark="1"] .xw-sheet-row,.xw-sheet[data-dark="1"] .xw-sheet-cancel{color:#e6e6e6}',
    '.xw-sheet[data-dark="1"] .xw-sheet-row+.xw-sheet-row{border-top-color:#2c2c2c}',
    '.xw-sheet[data-dark="1"] .xw-sheet-row:active,.xw-sheet[data-dark="1"] .xw-sheet-cancel:active{background:#2a2a2a}',
    '.xw-sheet[data-dark="1"] .xw-sheet-ic{color:#7d90b8}',
    '.xw-sheet[data-dark="1"] .xw-fs-btn{background:#2c2c2c;color:#ddd}',
    '.xw-sheet[data-dark="1"] .xw-fs-btn.is-on{background:#07c160;color:#fff}',
    '.xw-more-fab{position:fixed;top:calc(10px + env(safe-area-inset-top));right:14px;z-index:70;display:none;',
    'width:38px;height:38px;align-items:center;justify-content:center;margin:0;padding:0;border:none;border-radius:50%;',
    'background:rgba(40,38,34,.72);color:#fff;-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px);',
    'cursor:pointer;-webkit-tap-highlight-color:transparent;box-shadow:0 2px 10px rgba(0,0,0,.14)}',
    '.xw-more-fab.is-on{display:flex}',
    '@media (prefers-reduced-motion:reduce){.xw-sheet,.xw-sheet-ov,.xw-toast{transition:none}}',
  ].join('')

  // 面板行图标（currentColor 随面板配色）
  var XW_ICONS = {
    share:
      '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V4m0 0L8 8m4-4 4 4"/><path d="M7.5 11H7a3 3 0 0 0-3 3v3a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-3a3 3 0 0 0-3-3h-.5"/></svg>',
    link:
      '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/></svg>',
    font: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 19 8 6l5 13"/><path d="M4.8 14.5h6.4"/><path d="M15.5 19h5"/></svg>',
    download:
      '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11m0 0 4-4m-4 4-4-4"/><path d="M5 19h14"/></svg>',
  }

  ;(function () {
    if (document.getElementById('xw-ui-css')) return
    var st = document.createElement('style')
    st.id = 'xw-ui-css'
    st.textContent = XW_UI_CSS
    document.head.appendChild(st)
  })()

  /* 轻提示：居中黑底圆角，微信 Toast 同款，自动消失（同一时刻只留一个） */
  var xwToastTimer = null
  function xwToast(msg) {
    var el = document.getElementById('xw-toast')
    if (!el) {
      el = document.createElement('div')
      el.id = 'xw-toast'
      el.className = 'xw-toast'
      el.setAttribute('role', 'status')
      document.body.appendChild(el)
    }
    el.textContent = msg
    el.classList.add('is-on')
    clearTimeout(xwToastTimer)
    xwToastTimer = setTimeout(function () {
      el.classList.remove('is-on')
    }, 1700)
  }

  /* 复制文本：剪贴板 API 优先，不可用回落 execCommand（与代码块复制同兜底语义） */
  function xwLegacyCopy(text) {
    var ta = document.createElement('textarea')
    ta.value = text
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    var ok = false
    try {
      ok = document.execCommand('copy')
    } catch (e) {}
    document.body.removeChild(ta)
    return ok
  }
  function xwCopyText(text, ok, fail) {
    var done = function () {
      if (ok) ok()
    }
    var bad = function () {
      if (fail) fail()
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () {
        if (xwLegacyCopy(text)) done()
        else bad()
      })
    } else if (xwLegacyCopy(text)) {
      done()
    } else {
      bad()
    }
  }

  /* 底部操作面板（微信 action sheet 同款）：xwOpenSheet(行元素数组, 是否深色) */
  var xwSheetOnKey = null
  function xwCloseSheet() {
    var ov = document.getElementById('xw-sheet-ov')
    var panel = document.getElementById('xw-sheet')
    if (!ov && !panel) return
    if (xwSheetOnKey) {
      document.removeEventListener('keydown', xwSheetOnKey, true)
      xwSheetOnKey = null
    }
    if (ov) ov.classList.remove('is-on')
    if (panel) panel.classList.remove('is-open')
    // 等过渡结束再摘 DOM；用闭包变量判在场，防期间又开了一个面板
    setTimeout(function () {
      if (ov && ov.parentNode) ov.parentNode.removeChild(ov)
      if (panel && panel.parentNode) panel.parentNode.removeChild(panel)
    }, 280)
  }
  function xwOpenSheet(rows, dark) {
    xwCloseSheet()
    var ov = document.createElement('div')
    ov.id = 'xw-sheet-ov'
    ov.className = 'xw-sheet-ov'
    ov.addEventListener('click', xwCloseSheet)
    var panel = document.createElement('div')
    panel.id = 'xw-sheet'
    panel.className = 'xw-sheet'
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-modal', 'true')
    if (dark) panel.setAttribute('data-dark', '1')
    var card = document.createElement('div')
    card.className = 'xw-sheet-card'
    for (var i = 0; i < rows.length; i++) card.appendChild(rows[i])
    var cancel = document.createElement('div')
    cancel.className = 'xw-sheet-cancel'
    cancel.setAttribute('role', 'button')
    cancel.setAttribute('tabindex', '0')
    cancel.textContent = '取消'
    cancel.addEventListener('click', xwCloseSheet)
    panel.appendChild(card)
    panel.appendChild(cancel)
    // 不锁 body 滚动：灯箱打开时它已锁，这里再锁会与灯箱互相抵消（关面板时误解锁）
    document.body.appendChild(ov)
    document.body.appendChild(panel)
    xwSheetOnKey = function (e) {
      if (e.key === 'Escape') {
        xwCloseSheet()
        e.preventDefault()
      }
    }
    document.addEventListener('keydown', xwSheetOnKey, true)
    var show = function () {
      ov.classList.add('is-on')
      panel.classList.add('is-open')
    }
    if (window.requestAnimationFrame) requestAnimationFrame(show)
    else setTimeout(show, 16)
  }
  /* 面板行：icon + label（+ 可选的尾部节点，如字号分段控件）；onPick 为 null 则只展示不可点 */
  function xwSheetRow(icon, label, onPick, trailing) {
    var r = document.createElement('div')
    r.className = 'xw-sheet-row'
    if (onPick) {
      r.setAttribute('role', 'button')
      r.setAttribute('tabindex', '0')
    }
    r.innerHTML = '<span class="xw-sheet-ic">' + icon + '</span><span class="xw-sheet-lb">' + esc(label) + '</span>'
    if (trailing) r.appendChild(trailing)
    if (onPick) {
      r.addEventListener('click', onPick)
      r.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onPick()
        }
      })
    }
    return r
  }

  /* ---------------- 正文缩放（C11）+ 正文页右上角「…」聚合菜单（微信同款） ----------------
   * 字号只作用于正文容器（.rich）；缩放走 zoom——一次覆盖标题/正文/代码/表格，无需七主题逐套字号，
   * 不支持的浏览器降级为只缩放正文字号。记忆走 storeGet/storeSet（禁裸 localStorage）。
   * 「…」只在窄屏 + 导航滚出视野后浮现（顶部右下角不压导航），点开底部面板：分享 / 复制链接 / 字号。 */
  ;(function () {
    var FS_KEY = 'xw:reader:fs:v1'
    var FS_LABELS = ['小', '标准', '大', '特大']
    var FS_MULT = [0.9, 1, 1.15, 1.3]
    var FS_DEFAULT = 1 // 标准

    function fsZoomOk() {
      return !!(window.CSS && window.CSS.supports && window.CSS.supports('zoom', '1.15'))
    }
    function fsApply(i) {
      var mult = FS_MULT[i]
      var nodes = document.querySelectorAll('.rich')
      for (var k = 0; k < nodes.length; k++) {
        var n = nodes[k]
        if (fsZoomOk()) {
          n.style.zoom = mult === 1 ? '' : String(mult)
        } else {
          // 降级：只缩放正文容器字号（首遍读基线，避免二次放大叠加）
          if (n.__xwBaseFs == null) n.__xwBaseFs = parseFloat(window.getComputedStyle(n).fontSize) || 17
          n.style.fontSize = (n.__xwBaseFs * mult).toFixed(2) + 'px'
        }
      }
    }
    function fsGet() {
      var v = parseInt(storeGet(FS_KEY), 10)
      return v >= 0 && v < FS_MULT.length ? v : FS_DEFAULT
    }
    function fsSet(i) {
      storeSet(FS_KEY, String(i))
      fsApply(i)
    }

    if (!document.querySelector('.rich')) return // 列表 / 微博页无正文，不启用
    fsApply(fsGet())

    // 主题底色亮度 → 面板深浅（各主题变量名不同，用计算色判定，不引变量）
    function cssLum(c) {
      var m = /rgba?\(([^)]+)\)/.exec(c || '')
      if (!m) return null
      var p = m[1].split(',')
      if (p.length < 3) return null
      if (p.length > 3 && parseFloat(p[3]) === 0) return null
      var r = parseFloat(p[0])
      var g = parseFloat(p[1])
      var b = parseFloat(p[2])
      if (isNaN(r) || isNaN(g) || isNaN(b)) return null
      return (r * 299 + g * 587 + b * 114) / 1000
    }
    function themeDark() {
      var v = cssLum(window.getComputedStyle(document.body).backgroundColor)
      if (v == null) v = cssLum(window.getComputedStyle(document.documentElement).backgroundColor)
      return v != null && v < 128
    }

    function fsRow() {
      var seg = document.createElement('div')
      seg.className = 'xw-fs-seg'
      var cur = fsGet()
      var btns = []
      for (var i = 0; i < FS_LABELS.length; i++) {
        ;(function (i) {
          var b = document.createElement('button')
          b.type = 'button'
          b.className = 'xw-fs-btn' + (i === cur ? ' is-on' : '')
          b.textContent = FS_LABELS[i]
          b.addEventListener('click', function () {
            fsSet(i)
            for (var k = 0; k < btns.length; k++) {
              if (k === i) btns[k].classList.add('is-on')
              else btns[k].classList.remove('is-on')
            }
          })
          seg.appendChild(b)
          btns.push(b)
        })(i)
      }
      return xwSheetRow(XW_ICONS.font, '字号', null, seg)
    }

    function copyLink() {
      xwCopyText(
        location.href,
        function () {
          xwToast('已复制链接')
        },
        function () {
          xwToast('复制链接失败')
        }
      )
    }
    function doShare() {
      var sb = document.querySelector('.share-btn')
      if (sb) {
        sb.click() // 复用文章分享面板（复制链接 / 系统分享 / 卡片图 + 二维码）
        return
      }
      if (navigator.share) {
        try {
          var pr = navigator.share({ title: document.title, url: location.href })
          if (pr && pr.catch) pr.catch(function () {})
          return
        } catch (e) {}
      }
      copyLink()
    }

    function openMore() {
      xwOpenSheet(
        [
          xwSheetRow(XW_ICONS.share, '分享', function () {
            xwCloseSheet()
            doShare()
          }),
          xwSheetRow(XW_ICONS.link, '复制链接', function () {
            xwCloseSheet()
            copyLink()
          }),
          fsRow(),
        ],
        themeDark()
      )
    }

    var mq = window.matchMedia ? window.matchMedia('(max-width: 900px)') : null
    var fab = document.createElement('button')
    fab.type = 'button'
    fab.id = 'xw-more'
    fab.className = 'xw-more-fab'
    fab.setAttribute('aria-label', '更多操作')
    fab.title = '更多操作'
    fab.innerHTML =
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/></svg>'
    fab.addEventListener('click', openMore)
    document.body.appendChild(fab)

    var nav = document.querySelector('[data-xw-nav-sticky]') || document.querySelector('nav')
    var shown = false
    var recheck = null
    function navHidden() {
      if (!nav) return true
      // 吸顶导航收起时带 .xw-nav-hide（且收起有过渡，rect 在过渡中仍是旧值，故同时看类名）
      if (nav.classList && nav.classList.contains('xw-nav-hide')) return true
      return nav.getBoundingClientRect().bottom <= 8
    }
    function update() {
      var on = false
      if (!mq || mq.matches) {
        var y = window.pageYOffset || document.documentElement.scrollTop || 0
        if (y > 120) on = navHidden()
      }
      if (on === shown) return
      shown = on
      if (on) fab.classList.add('is-on')
      else fab.classList.remove('is-on')
    }
    function onScroll() {
      update()
      // 导航收起有过渡，过渡结束后复核一次（否则只在滚动瞬间测到旧 rect，FAB 永远不浮现）
      clearTimeout(recheck)
      recheck = setTimeout(update, 280)
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', update)
    update()
  })()

  /* ---------------- 图片灯箱：正文图 + 微博配图，点击全屏查看 ----------------
   * 手势：单指/滚轮缩放（双指捏合）、拖动平移、双击放大复原、左右滑动切换同组图片、
   * 未放大时下拉关闭；长按弹「保存图片 / 复制图片地址」（微信图片查看器同款）。
   * 纯 JS + 内联 style（CSP style-src 允许内联），无外部依赖。 */
  ;(function () {
    var lb = null
    var imgEl = null
    var counterEl = null
    var group = [] // 同组图片 URL
    var idx = 0
    var scale = 1
    var tx = 0
    var ty = 0
    var pinchDist = 0
    var pointers = new Map()
    var lastTap = 0
    var dragY = 0 // 未放大时下拉关闭的位移
    var pressTimer = null // 长按计时
    var pressAt = null

    function apply() {
      imgEl.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')'
    }
    function reset() {
      scale = 1
      tx = 0
      ty = 0
      dragY = 0
      apply()
      if (lb) lb.style.background = 'rgba(0,0,0,.92)'
    }
    function show(i) {
      idx = (i + group.length) % group.length
      imgEl.src = group[idx]
      reset()
      // 计数器统一在这里更新：键盘翻页（onKey）与触摸滑动都走 show，不会再漏
      if (counterEl) counterEl.textContent = group.length > 1 ? idx + 1 + ' / ' + group.length : ''
    }
    function close() {
      if (!lb) return
      if (pressTimer) {
        clearTimeout(pressTimer)
        pressTimer = null
      }
      pressAt = null
      document.removeEventListener('keydown', onKey, true)
      lb.remove()
      lb = null
      imgEl = null
      counterEl = null
      group = []
      // 残留触点会污染下次 open 后的捏合/滑动判定（如捏合中途直接关闭）
      pointers.clear()
      pinchDist = 0
      document.body.style.overflow = ''
    }
    function onKey(e) {
      if (!lb) return
      if (e.key === 'Escape') close()
      else if (e.key === 'ArrowRight' && group.length > 1) show(idx + 1)
      else if (e.key === 'ArrowLeft' && group.length > 1) show(idx - 1)
      else return
      e.preventDefault()
    }
    function open(target) {
      // 同组：同一容器里的所有内容图（文章正文 / 微博九图），按 DOM 顺序
      var holder = target.closest('.rich, .wb-imgs, .wb-card') || document.body
      var imgs = [].slice.call(holder.querySelectorAll('img')).filter(function (im) {
        // 同入口委托口径排除小图（<100px，头像/图标/表情）：键盘翻页不翻进 22px 表情再被拉伸成模糊大图
        var w = im.getBoundingClientRect().width
        return (im.currentSrc || im.src) && !im.closest('a') && !(w && w < 100)
      })
      group = imgs.map(function (im) {
        return im.currentSrc || im.src
      })
      idx = Math.max(0, imgs.indexOf(target))
      if (!group.length) return

      lb = document.createElement('div')
      lb.setAttribute(
        'style',
        'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.92);display:flex;align-items:center;justify-content:center;touch-action:none;cursor:zoom-out;'
      )
      var counter = document.createElement('div')
      counter.setAttribute(
        'style',
        'position:absolute;top:calc(12px + env(safe-area-inset-top));left:0;right:0;text-align:center;color:#fff;font-size:13px;opacity:.7;pointer-events:none;font-family:-apple-system,sans-serif;'
      )
      var btnClose = document.createElement('div')
      btnClose.setAttribute(
        'style',
        'position:absolute;top:calc(6px + env(safe-area-inset-top));right:10px;width:40px;height:40px;line-height:38px;text-align:center;color:#fff;font-size:26px;cursor:pointer;font-family:-apple-system,sans-serif;'
      )
      btnClose.textContent = '×'
      btnClose.addEventListener('click', close)
      imgEl = document.createElement('img')
      imgEl.setAttribute('style', 'max-width:92vw;max-height:88vh;transition:transform .18s ease;will-change:transform;user-select:none;-webkit-user-drag:none;-webkit-touch-callout:none;')
      lb.appendChild(imgEl)
      lb.appendChild(counter)
      lb.appendChild(btnClose)
      document.body.appendChild(lb)
      document.body.style.overflow = 'hidden'
      counterEl = counter
      counter.textContent = group.length > 1 ? (idx + 1) + ' / ' + group.length : ''
      document.addEventListener('keydown', onKey, true)

      // 指针事件统一处理鼠标拖动 / 触摸 / 双指捏合
      lb.addEventListener('pointerdown', function (e) {
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
        if (pointers.size === 2) {
          var ps = [].slice.call(pointers.values())
          pinchDist = Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y)
        }
        // 双击（300ms 内两次 tap）放大 1↔2.5
        var now = Date.now()
        if (now - lastTap < 300 && pointers.size === 1) {
          scale = scale > 1.4 ? 1 : 2.5
          if (scale === 1) {
            tx = 0
            ty = 0
          }
          apply()
        }
        lastTap = now
        imgEl.style.transition = 'none'
      })
      lb.addEventListener('pointermove', function (e) {
        if (!pointers.has(e.pointerId)) return
        var prev = pointers.get(e.pointerId)
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
        if (pointers.size === 2) {
          var ps = [].slice.call(pointers.values())
          var d = Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y)
          if (pinchDist > 0) {
            scale = Math.min(6, Math.max(1, scale * (d / pinchDist)))
            apply()
          }
          pinchDist = d
          return
        }
        if (scale > 1) {
          tx += e.clientX - prev.x
          ty += e.clientY - prev.y
          apply()
          return
        }
        // 未放大时：纵向拖是下拉关闭（跟手 + 背景渐透），横向拖给切图跟手反馈
        if (startPos) {
          var tdx = e.clientX - startPos.x
          var tdy = e.clientY - startPos.y
          if (Math.abs(tdy) > Math.abs(tdx)) {
            dragY = tdy
            imgEl.style.transform = 'translateY(' + tdy + 'px)'
            lb.style.background = 'rgba(0,0,0,' + Math.max(0.3, 0.92 - Math.abs(tdy) / 520).toFixed(3) + ')'
          } else if (group.length > 1 && Math.abs(tdx) > 0) {
            imgEl.style.transform = 'translateX(' + tdx / 3 + 'px)'
          }
        }
      })
      var startPos = null
      lb.addEventListener('pointerdown', function (e) {
        if (pointers.size === 1) startPos = { x: e.clientX, y: e.clientY, t: Date.now() }
      })
      lb.addEventListener('pointerup', function (e) {
        var wasPinch = pointers.size >= 2
        pointers.delete(e.pointerId)
        pinchDist = 0
        imgEl.style.transition = 'transform .18s ease'
        if (wasPinch) return
        if (startPos && scale === 1) {
          var dx = e.clientX - startPos.x
          var dy = e.clientY - startPos.y
          var dt = Date.now() - startPos.t
          // 下拉关闭（微信图片查看器同款）：够远且纵向为主，抬手即关
          if (dt < 700 && dy > 100 && Math.abs(dy) > Math.abs(dx)) {
            startPos = null
            close()
            return
          }
          if (group.length > 1 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) && dt < 600) {
            show(idx + (dx < 0 ? 1 : -1))
            startPos = null
            return
          }
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8 && e.target === lb) {
            close()
            startPos = null
            return
          }
        }
        startPos = null
        reset()
      })
      lb.addEventListener('pointercancel', function (e) {
        pointers.delete(e.pointerId)
        pinchDist = 0
        reset()
      })
      // 桌面滚轮缩放
      lb.addEventListener(
        'wheel',
        function (e) {
          e.preventDefault()
          scale = Math.min(6, Math.max(1, scale * (e.deltaY < 0 ? 1.15 : 0.87)))
          if (scale === 1) {
            tx = 0
            ty = 0
          }
          apply()
        },
        { passive: false }
      )

      // 长按（在图上按住 550ms 不动）：弹「保存图片 / 复制图片地址」（微信图片查看器同款长按菜单）
      function pressCancel() {
        if (pressTimer) {
          clearTimeout(pressTimer)
          pressTimer = null
        }
        pressAt = null
      }
      lb.addEventListener('pointerdown', function (e) {
        if (pointers.size !== 1 || e.target !== imgEl) return
        pressAt = { x: e.clientX, y: e.clientY }
        if (pressTimer) clearTimeout(pressTimer)
        pressTimer = setTimeout(function () {
          pressTimer = null
          if (!lb || pointers.size !== 1 || scale > 1) return
          var url = group[idx]
          if (!url) return
          xwOpenSheet(
            [
              xwSheetRow(XW_ICONS.download, '保存图片', function () {
                xwCloseSheet()
                var a = document.createElement('a')
                a.href = url
                a.download = ''
                a.rel = 'noopener'
                document.body.appendChild(a)
                a.click()
                document.body.removeChild(a)
                xwToast('已保存，若未开始下载请长按图片另存')
              }),
              xwSheetRow(XW_ICONS.link, '复制图片地址', function () {
                xwCloseSheet()
                xwCopyText(url, function () {
                  xwToast('已复制图片地址')
                })
              }),
            ],
            true
          )
        }, 550)
      })
      lb.addEventListener('pointermove', function (e) {
        if (!pressAt) return
        if (Math.abs(e.clientX - pressAt.x) > 10 || Math.abs(e.clientY - pressAt.y) > 10) pressCancel()
      })
      lb.addEventListener('pointerup', pressCancel)
      lb.addEventListener('pointercancel', pressCancel)

      show(idx)
    }

    // 委托点击：正文图与微博配图进入灯箱（编辑器里 data-og-image 的 meta 不含 img，不受影响）
    document.addEventListener('click', function (e) {
      var t = e.target
      if (!t || t.tagName !== 'IMG') return
      // 排除头像、图标等小图（<100px）与已带链接的图
      var r = t.getBoundingClientRect()
      if (r.width && r.width < 100) return
      if (t.closest('a')) return
      if (!t.closest('.rich, .wb-imgs')) return
      e.preventDefault()
      open(t)
    })
  })()

  /* ---------------- 返回顶部：长文滚动过一屏后右下角浮现 ----------------
   * 纯 JS + 内联 style（灯箱同路），样式自含不给七主题加负担；底部贴 safe-area */
  ;(function () {
    var btn = document.createElement('button')
    btn.type = 'button'
    btn.setAttribute('aria-label', '返回顶部')
    btn.title = '返回顶部'
    btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>'
    btn.style.cssText =
      'display:none;position:fixed;right:18px;bottom:calc(18px + env(safe-area-inset-bottom));z-index:50;' +
      'width:40px;height:40px;border:none;border-radius:50%;cursor:pointer;' +
      'background:rgba(40,38,34,0.78);color:#fff;box-shadow:0 2px 10px rgba(0,0,0,0.18);' +
      '-webkit-tap-highlight-color:transparent;align-items:center;justify-content:center;'
    var visible = false
    function update() {
      var y = window.pageYOffset || document.documentElement.scrollTop || 0
      var show = y > 480
      if (show === visible) return
      visible = show
      btn.style.display = show ? 'flex' : 'none'
    }
    window.addEventListener('scroll', update, { passive: true })
    btn.addEventListener('click', function () {
      var smooth = 'scrollBehavior' in document.documentElement.style &&
        !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
      if (smooth) window.scrollTo({ top: 0, behavior: 'smooth' })
      else window.scrollTo(0, 0)
    })
    document.body.appendChild(btn)
    update()
  })()

  /* ---------------- 代码块一键复制：.rich pre 右上角常驻小按钮 ----------------
   * 包一层定位容器（七主题无 .rich > pre 子选择器，安全），剪贴板 API 不可用时回落 execCommand */
  ;(function () {
    function flash(btn, text) {
      btn.textContent = text
      clearTimeout(btn.__xwTimer)
      btn.__xwTimer = setTimeout(function () {
        btn.textContent = '复制代码'
      }, 1400)
    }
    function legacyCopy(text) {
      var ta = document.createElement('textarea')
      ta.value = text
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;'
      document.body.appendChild(ta)
      ta.focus()
      ta.select()
      var ok = false
      try {
        ok = document.execCommand('copy')
      } catch (e) {}
      document.body.removeChild(ta)
      return ok
    }
    var pres = document.querySelectorAll('.rich pre')
    for (var i = 0; i < pres.length; i++) {
      ;(function (pre) {
        var wrap = document.createElement('div')
        wrap.style.cssText = 'position:relative;'
        pre.parentNode.insertBefore(wrap, pre)
        wrap.appendChild(pre)
        var btn = document.createElement('button')
        btn.type = 'button'
        btn.textContent = '复制代码'
        btn.setAttribute('aria-label', '复制代码')
        btn.style.cssText =
          'position:absolute;top:8px;right:8px;z-index:1;padding:4px 10px;font-size:12px;line-height:1.4;' +
          'border:1px solid rgba(0,0,0,0.1);border-radius:8px;cursor:pointer;' +
          'background:rgba(255,255,255,0.85);color:#555;backdrop-filter:blur(2px);' +
          '-webkit-tap-highlight-color:transparent;'
        btn.addEventListener('click', function (e) {
          e.stopPropagation()
          var text = pre.innerText || pre.textContent || ''
          var done = function () {
            flash(btn, '已复制')
          }
          var fail = function () {
            flash(btn, '复制失败')
          }
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done, function () {
              ;(legacyCopy(text) ? done : fail)()
            })
          } else {
            ;(legacyCopy(text) ? done : fail)()
          }
        })
        wrap.appendChild(btn)
      })(pres[i])
    }
  })()

  /* ---------------- 标题锚点 ¶：桌面 hover h2/h3 浮现，点击复制带锚点的链接 ----------------
   * id 由服务端 pages.ts headingAnchors 注入（toc-N）；触屏无 hover 不出，防误触 */
  ;(function () {
    if (!window.matchMedia || !window.matchMedia('(hover: hover)').matches) return
    var rich = document.querySelector('.rich')
    if (!rich) return
    var heads = rich.querySelectorAll('h2[id], h3[id]')
    var pinned = null
    function copyUrl(url, ok) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(ok, function () {})
      } else {
        var ta = document.createElement('textarea')
        ta.value = url
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;'
        document.body.appendChild(ta)
        ta.select()
        try {
          document.execCommand('copy')
          ok()
        } catch (e) {}
        document.body.removeChild(ta)
      }
    }
    for (var i = 0; i < heads.length; i++) {
      ;(function (h) {
        h.addEventListener('mouseenter', function () {
          if (h.querySelector('.xw-hanchor')) return
          var a = document.createElement('a')
          a.className = 'xw-hanchor'
          a.href = '#' + h.id
          a.textContent = '¶'
          a.title = '复制本节链接'
          a.setAttribute('aria-label', '复制本节链接')
          a.style.cssText = 'margin-left:8px;font-weight:400;text-decoration:none;opacity:0.55;color:inherit;'
          a.addEventListener('click', function (e) {
            e.preventDefault()
            copyUrl(location.href.split('#')[0] + '#' + h.id, function () {
              a.textContent = '✓'
              pinned = a
              setTimeout(function () {
                pinned = null
                if (a.parentNode) a.parentNode.removeChild(a)
              }, 1100)
            })
          })
          h.appendChild(a)
        })
        h.addEventListener('mouseleave', function () {
          if (pinned && pinned.parentNode === h) return
          var a = h.querySelector('.xw-hanchor')
          if (a) a.parentNode.removeChild(a)
        })
      })(heads[i])
    }
  })()

  /* ---------------- 创作热力图：窄屏横向溢出时默认滚到最右（最新的周），一眼看到最近更新 ----------------
   * 不溢出（桌面端整年放得下）时赋值无效，天然不滚动 */
  ;(function () {
    var scrollers = document.querySelectorAll('.hm-scroll')
    for (var i = 0; i < scrollers.length; i++) scrollers[i].scrollLeft = scrollers[i].scrollWidth
  })()

  /* ---------------- 阅读工具条：文章页顶部进度条 + 章节胶囊 + 吸顶导航收放 + 目录 scrollspy ----------------
   * 进度条与章节胶囊内联样式自含（填充色走各主题一行 CSS 钩子 .xw-readbar-fill）；
   * 带 data-xw-nav-sticky 的导航（wechat 先行）下滚收起、上滑浮现，收起后章节胶囊接力报方位；
   * wechat 桌面目录卡（.wx-toc）随滚动高亮当前小节。rAF 节流，无标题/无滚动的短页全部空转 */
  ;(function () {
    var rich = document.querySelector('.rich')
    if (!rich) return
    var heads = rich.querySelectorAll('h2[id], h3[id]')
    var headList = []
    for (var i = 0; i < heads.length; i++) {
      headList.push({ el: heads[i], text: (heads[i].textContent || '').trim(), id: heads[i].id })
    }
    var tocLinks = {}
    var toc = document.querySelector('.wx-toc')
    if (toc) {
      var links = toc.querySelectorAll('a[href^="#"]')
      for (var j = 0; j < links.length; j++) tocLinks[links[j].getAttribute('href').slice(1)] = links[j]
    }
    var bar = document.createElement('div')
    bar.setAttribute('aria-hidden', 'true')
    bar.style.cssText = 'position:fixed;top:0;left:0;right:0;height:3px;z-index:80;pointer-events:none;'
    var fill = document.createElement('i')
    fill.className = 'xw-readbar-fill'
    fill.style.cssText = 'display:block;height:100%;width:0;'
    bar.appendChild(fill)
    var chip = document.createElement('span')
    chip.className = 'xw-readbar-chip'
    chip.setAttribute('aria-hidden', 'true')
    chip.style.cssText =
      'position:fixed;top:10px;left:16px;z-index:81;max-width:60%;padding:4px 12px;border-radius:999px;' +
      'font-size:12px;line-height:1.4;color:#fff;background:rgba(40,38,34,0.72);-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px);' +
      'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none;opacity:0;transition:opacity 0.2s ease;'
    document.body.appendChild(bar)
    document.body.appendChild(chip)
    var nav = document.querySelector('[data-xw-nav-sticky]')
    var lastY = window.pageYOffset || 0

    function currentHeading() {
      var cur = null
      for (var k = 0; k < headList.length; k++) {
        if (headList[k].el.getBoundingClientRect().top <= 72) cur = headList[k]
        else break
      }
      return cur
    }

    function onScroll() {
      // 先集中读、后集中写（避免读写交错引发布局抖动）；不走 rAF——标签页失焦时 rAF
      // 停摆会让节流阀卡死在 true、处理器永久失灵（实机抓过），处理器本身足够便宜
      var y = window.pageYOffset || document.documentElement.scrollTop || 0
      var doc = document.documentElement
      var max = doc.scrollHeight - window.innerHeight
      var pct = (max > 0 ? Math.min(1, Math.max(0, y / max)) : 0) * 100
      var deep = y > 320
      var cur = deep ? currentHeading() : null
      var navWasHidden = nav ? nav.classList.contains('xw-nav-hide') : false
      if (nav) {
        if (y > lastY + 4 && y > 240) nav.classList.add('xw-nav-hide')
        else if (y < lastY - 4) nav.classList.remove('xw-nav-hide')
      }
      lastY = y
      var show = !!cur && (!nav || nav.classList.contains('xw-nav-hide'))
      fill.style.width = pct.toFixed(2) + '%'
      if (show) {
        chip.textContent = cur.text
        chip.style.opacity = '1'
      } else if (navWasHidden || chip.style.opacity === '1') {
        chip.style.opacity = '0'
      }
      if (toc) {
        for (var id in tocLinks) {
          if (tocLinks[id].classList.contains('is-current')) tocLinks[id].classList.remove('is-current')
        }
        if (cur && tocLinks[cur.id]) tocLinks[cur.id].classList.add('is-current')
      }
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    onScroll()
  })()

  /* ---------------- 搜索框：输入联想 + 最近搜索（2026-11 搜索强化） ----------------
   * 只增强「表单提交到 /search」的那个输入框：八套主题的搜索框 action 都是 /search，
   * 选择器不依赖各家的 class（mn-search-input / rn-search-input…），主题改样式不用管这里。
   * 联想：180ms 防抖 + abort 掉上一发（打字快时不排队），↑↓ 选择 / Enter 进选中项 /
   * Esc 收起；没高亮任何一项时 Enter 走表单原生的提交，行为与没有这段脚本时一致。
   * 最近搜索：本地记 8 条，聚焦且输入为空时列出，可一键清空。
   * 整段任何一步失败都静默跳过——搜索框必须还能正常回车搜索。 */
  var SUG_HIST_KEY = 'xw-search-history'
  var SUG_KIND = { tag: '标签', post: '文章', page: '页面' }

  function sugHistory() {
    var raw = storeGet(SUG_HIST_KEY)
    if (!raw) return []
    try {
      var arr = JSON.parse(raw)
      if (!Array.isArray(arr)) return []
      return arr.filter(function (s) {
        return typeof s === 'string' && s
      }).slice(0, 8)
    } catch (e) {
      return []
    }
  }
  function sugRemember(q) {
    q = String(q || '').trim().slice(0, 60)
    if (!q) return
    var list = sugHistory().filter(function (s) {
      return s !== q
    })
    list.unshift(q)
    storeSet(SUG_HIST_KEY, JSON.stringify(list.slice(0, 8)))
  }
  function sugStyle() {
    if (document.getElementById('xw-sug-style')) return
    var css =
      '.xw-sug{position:absolute;z-index:70;left:0;right:0;top:100%;margin-top:6px;background:#fff;color:#1a1a1a;border:1px solid rgba(0,0,0,.12);border-radius:10px;box-shadow:0 14px 34px rgba(0,0,0,.18);overflow:hidden;text-align:left}' +
      '.xw-sug-item{display:flex;gap:8px;align-items:center;padding:9px 12px;font-size:14px;line-height:1.3;text-decoration:none;color:#1a1a1a;cursor:pointer}' +
      '.xw-sug-item:hover,.xw-sug-item.is-active{background:#f4f4f4}' +
      '.xw-sug-kind{flex:0 0 auto;font-size:11px;line-height:1.6;color:#8a8a8a;border:1px solid #e2e2e2;border-radius:4px;padding:0 4px}' +
      '.xw-sug-text{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '.xw-sug-head{display:flex;justify-content:space-between;align-items:center;padding:8px 12px 4px;font-size:11px;color:#999}' +
      '.xw-sug-clear{background:none;border:0;padding:0;font:inherit;color:#999;cursor:pointer;text-decoration:underline}'
    var st = document.createElement('style')
    st.id = 'xw-sug-style'
    st.textContent = css
    document.head.appendChild(st)
  }
  function initSearchBox(input) {
    var form = input.form || input.closest('form')
    if (!form) return
    sugStyle()
    var box = document.createElement('div')
    box.className = 'xw-sug'
    box.setAttribute('role', 'listbox')
    box.hidden = true
    if (window.getComputedStyle && getComputedStyle(form).position === 'static') form.style.position = 'relative'
    form.appendChild(box)

    var timer = null
    var ctrl = null
    var items = []
    var active = -1

    function close() {
      box.hidden = true
      box.innerHTML = ''
      items = []
      active = -1
    }
    function row(kind, text, href) {
      var a = document.createElement('a')
      a.className = 'xw-sug-item'
      a.href = href
      var k = document.createElement('span')
      k.className = 'xw-sug-kind'
      k.textContent = kind
      var t = document.createElement('span')
      t.className = 'xw-sug-text'
      t.textContent = text
      a.appendChild(k)
      a.appendChild(t)
      items.push(a)
      box.appendChild(a)
    }
    function renderSuggest(list) {
      box.innerHTML = ''
      items = []
      active = -1
      if (!list || !list.length) return close()
      for (var i = 0; i < list.length; i++) {
        var it = list[i]
        if (!it || !it.href || !it.text) continue
        row(SUG_KIND[it.type] || '搜索', String(it.text), it.href)
      }
      if (!items.length) return close()
      box.hidden = false
    }
    function renderHistory() {
      var list = sugHistory()
      if (!list.length) return close()
      box.innerHTML = ''
      items = []
      active = -1
      var head = document.createElement('div')
      head.className = 'xw-sug-head'
      var title = document.createElement('span')
      title.textContent = '最近搜索'
      var clr = document.createElement('button')
      clr.type = 'button'
      clr.className = 'xw-sug-clear'
      clr.textContent = '清空'
      clr.addEventListener('click', function () {
        storeSet(SUG_HIST_KEY, '[]')
        close()
      })
      head.appendChild(title)
      head.appendChild(clr)
      box.appendChild(head)
      for (var i = 0; i < list.length; i++) row('搜索', list[i], '/search?q=' + encodeURIComponent(list[i]))
      box.hidden = false
    }
    function paint() {
      for (var i = 0; i < items.length; i++) {
        if (i === active) items[i].className = 'xw-sug-item is-active'
        else items[i].className = 'xw-sug-item'
      }
    }

    input.setAttribute('autocomplete', 'off')
    input.addEventListener('input', function () {
      var v = input.value.trim()
      clearTimeout(timer)
      if (!v) {
        if (ctrl) ctrl.abort()
        renderHistory()
        return
      }
      timer = setTimeout(function () {
        if (ctrl) ctrl.abort()
        ctrl = typeof AbortController === 'function' ? new AbortController() : null
        fetch('/api/public/search-suggest?q=' + encodeURIComponent(v), ctrl ? { signal: ctrl.signal } : undefined)
          .then(function (r) {
            return r.ok ? r.json() : null
          })
          .then(function (d) {
            // 只认「回来的还是当前这串」的结果：防抖窗口内又改了字就丢掉旧响应
            if (d && d.items && input.value.trim() === v) renderSuggest(d.items)
          })
          .catch(function () {
            /* 联想失败就安静地什么都不显示 */
          })
      }, 180)
    })
    input.addEventListener('focus', function () {
      if (!input.value.trim()) renderHistory()
    })
    input.addEventListener('keydown', function (e) {
      if (box.hidden) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!items.length) return
        e.preventDefault()
        active = e.key === 'ArrowDown' ? (active + 1) % items.length : (active - 1 + items.length) % items.length
        paint()
      } else if (e.key === 'Enter') {
        if (active >= 0 && items[active]) {
          e.preventDefault()
          location.href = items[active].href
        }
      } else if (e.key === 'Escape' || e.key === 'Esc') {
        close()
      }
    })
    form.addEventListener('submit', function () {
      sugRemember(input.value)
    })
    document.addEventListener('click', function (e) {
      if (!box.hidden && !form.contains(e.target)) close()
    })
  }
  var searchInputs = document.querySelectorAll('form[action="/search"] input[name="q"]')
  for (var si = 0; si < searchInputs.length; si++) initSearchBox(searchInputs[si])

  /* ---------------- 微博长文折叠（超过 5 行折起来，点「显示全文」展开） ----------------
   * 折叠本身是纯 CSS（主题里的 -webkit-line-clamp:5，SSR 就是折态，不会先全文闪一下再收）；
   * 这里只干三件事：
   *   1) 量出「到底有没有超过 5 行」再决定放不放按钮——服务端算不出渲染行数（同 200 字，宽屏 4 行、
   *      窄屏 9 行），按字数猜阈值两头不讨好。测量取 scrollHeight 与 Range 高度的较大值：被 clamp
   *      的元素在 Chrome 下 scrollHeight 就是全文高度（实测 760 vs 136），Range 兜住别的引擎。
   *   2) 点击切换 is-open / 按钮文案 / aria-expanded。
   *   3) 从 #wb-<id> 直接进来的（首页入口卡、分享卡链接）自动展开那一条：读者点「看这条」是冲着
   *      这条内容来的，再让他自己点一次「显示全文」没道理。
   * 无 JS 时按钮恒 hidden，靠布局里的 <noscript> 解除折叠（宁长不截断）。 */
  ;(function () {
    var texts = document.querySelectorAll('.wb-text[data-wb-text]')
    if (!texts.length && !document.querySelector('.wb-card')) return

    function moreOf(el) {
      var n = el.nextElementSibling
      return n && n.getAttribute && n.hasAttribute('data-wb-more-wrap') ? n : null
    }
    // 全文自然高度：clamp 只裁显示，scrollHeight / Range 仍按完整内容算
    function naturalH(el) {
      var h = el.scrollHeight
      try {
        var r = document.createRange()
        r.selectNodeContents(el)
        var rh = r.getBoundingClientRect().height
        if (rh > h) h = rh
      } catch (e) {
        /* Range 不支持：只信 scrollHeight */
      }
      return h
    }
    function setOpen(el, more, open) {
      if (open) el.classList.add('is-open')
      else el.classList.remove('is-open')
      var btn = more.querySelector('[data-wb-more]')
      if (!btn) return
      btn.setAttribute('aria-expanded', open ? 'true' : 'false')
      btn.textContent = open ? '收起' : '显示全文'
      // 展开态要留着按钮（能收回去）；折叠态按是否真溢出决定
      more.hidden = open ? false : naturalH(el) - el.clientHeight <= 2
    }
    // 卡片就地编辑会整块换掉 .wb-text 的 innerHTML（site.js 微博管理段）：改长了要有按钮、
    // 改短了要收按钮、正文被清空要摘掉折叠容器——所以折叠结构必须能按需重建，不能只在首屏建一次
    function ensureMore(el) {
      var more = moreOf(el)
      if (more) return more
      var card = el.closest ? el.closest('.wb-card') : null
      var id = el.id
      if (!id) {
        id = 'wb-text-' + ((card && card.id ? card.id : '').replace(/^wb-/, '') || Date.now())
        el.id = id
      }
      more = document.createElement('div')
      more.className = 'wb-more'
      more.setAttribute('data-wb-more-wrap', '')
      more.hidden = true
      more.innerHTML =
        '<button class="wb-more-btn" type="button" data-wb-more aria-expanded="false" aria-controls="' +
        esc(id) +
        '">显示全文</button>'
      el.parentNode.insertBefore(more, el.nextSibling)
      return more
    }
    function syncCard(card) {
      if (!card) return
      var el = card.querySelector('.wb-text')
      var more = card.querySelector('[data-wb-more-wrap]')
      // 正文被清空的纯媒体微博：折叠容器跟着走，别留一个空按钮
      if (!el) {
        if (more) more.remove()
        return
      }
      el.setAttribute('data-wb-text', '')
      setOpen(el, more || ensureMore(el), false)
    }
    function syncAll() {
      var list = document.querySelectorAll('.wb-text[data-wb-text]')
      for (var i = 0; i < list.length; i++) {
        var more = moreOf(list[i])
        if (more) setOpen(list[i], more, list[i].classList.contains('is-open'))
      }
    }
    syncAll()

    document.addEventListener('click', function (e) {
      var t = e.target
      var btn = t && t.closest ? t.closest('[data-wb-more]') : null
      if (!btn) return
      var more = btn.parentNode
      var el = more && more.previousElementSibling
      if (!el || !el.hasAttribute || !el.hasAttribute('data-wb-text')) return
      setOpen(el, more, !el.classList.contains('is-open'))
    })

    // 微博就地编辑保存后由管理段派发（见「前台微博卡管理」段）
    document.addEventListener('xw:wb-card-sync', function (e) {
      syncCard(e.detail)
    })

    // 直接命中某条微博的链接：展开它（此时按钮对读者是「收起」）
    function openById(id) {
      if (!id) return
      var el = document.getElementById('wb-text-' + id)
      if (!el) return
      var more = moreOf(el)
      if (more && naturalH(el) - el.clientHeight > 2) setOpen(el, more, true)
    }
    var hash = /^#wb-(\d+)$/.exec(location.hash || '')
    if (hash) openById(hash[1])
    window.addEventListener('hashchange', function () {
      var m = /^#wb-(\d+)$/.exec(location.hash || '')
      if (m) openById(m[1])
    })
    // 宽度变了（手机横竖屏 / 窗口拉伸）：已展开的不动，折叠中的重新判断该不该给按钮
    var rt = 0
    window.addEventListener('resize', function () {
      if (rt) clearTimeout(rt)
      rt = setTimeout(syncAll, 200)
    })
  })()

  /* ---------------- 微博阅读量（曝光埋点，服务端见 src/api.ts /public/weibo/views） ----------------
   * 微博页整页走边缘缓存：服务端渲染时 +1 会把「缓存命中」全漏掉，回源那一次又给整页 15 条
   * 一起加——两头都不准。这里按卡片真正进入视口才算一次阅读（长卡片按「占屏 70%」放宽，
   * 否则比屏幕还高的卡片永远到不了 50%）。同一浏览器对同一条只报一次：localStorage 记住
   * 看过的 id（上限 600，超了淘汰最早的）。机器人多数不跑 JS，刷不虚这个数字；站长登录后
   * 服务端直接跳过计数。没有 IntersectionObserver 的老浏览器不计数，页面照常。 */
  ;(function () {
    var KEY = 'xw_wb_seen'
    var MAX_SEEN = 600
    var cards = document.querySelectorAll('.wb-card[id^="wb-"]')
    if (!cards.length || typeof IntersectionObserver !== 'function') return
    var seen = {}
    try {
      seen = JSON.parse(localStorage.getItem(KEY) || '{}') || {}
    } catch (e) {
      seen = {}
    }
    var queue = []
    var timer = 0
    function saveSeen() {
      var keys = Object.keys(seen)
      if (keys.length > MAX_SEEN) {
        keys.sort(function (a, b) {
          return seen[a] - seen[b]
        })
        for (var i = 0; i < keys.length - MAX_SEEN; i++) delete seen[keys[i]]
      }
      try {
        localStorage.setItem(KEY, JSON.stringify(seen))
      } catch (e) {
        /* 隐私模式 / 配额满：本次照常上报，只是下次可能重复计一次 */
      }
    }
    function flush() {
      timer = 0
      if (!queue.length) return
      var ids = queue
      queue = []
      saveSeen() // 先落盘：这一批发失败也不重复报
      var body = JSON.stringify({ ids: ids })
      if (navigator.sendBeacon) {
        try {
          if (navigator.sendBeacon('/api/public/weibo/views', new Blob([body], { type: 'application/json' }))) return
        } catch (e) {
          /* 退回 fetch */
        }
      }
      fetch('/api/public/weibo/views', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
        credentials: 'same-origin',
        keepalive: true,
      }).catch(function () {})
    }
    var io = new IntersectionObserver(
      function (entries) {
        for (var i = 0; i < entries.length; i++) {
          var en = entries[i]
          if (!en.isIntersecting) continue
          // 比屏幕还高的卡片：交集高度占屏 70% 以上也算看过了
          var tall = en.intersectionRect && en.intersectionRect.height >= (window.innerHeight || 0) * 0.7
          if (en.intersectionRatio < 0.5 && !tall) continue
          io.unobserve(en.target)
          var id = parseInt(String(en.target.id).slice(3), 10)
          if (!id || seen[id]) continue
          seen[id] = Date.now()
          queue.push(id)
          if (timer) clearTimeout(timer)
          timer = setTimeout(flush, 1200)
        }
      },
      { threshold: [0, 0.25, 0.5, 0.75, 1] }
    )
    for (var ci = 0; ci < cards.length; ci++) {
      var cid = parseInt(String(cards[ci].id).slice(3), 10)
      if (!cid || seen[cid]) continue
      io.observe(cards[ci])
    }
    // 切页 / 关标签前补发：1.2 秒合并窗口里已经滚过去的那些不能丢
    window.addEventListener('pagehide', function () {
      if (timer) clearTimeout(timer)
      flush()
    })
  })()

  /* ---------------- 站内公告的「关闭」记忆（服务端渲染进页面骨架，机制在 src/announce.ts） ----------------
   * 公告条本身是 SSR 的（无 JS 也能看、不进页面缓存问题口径），这里只管读者点 × 的本地记忆：
   * localStorage 存一份「id:updated_at」键表——站长改了内容 updated_at 就变，关过的人会重新看到新版。
   * 存不进去（隐私加固浏览器）就退化成「关掉但下次刷新又出现」，不影响页面其它交互。 */
  ;(function () {
    var box = document.querySelector('.xw-ann')
    if (!box) return
    var KEY = 'xw-ann-closed'
    var MAX = 30
    var closed = []
    try {
      var parsed = JSON.parse(storeGet(KEY) || '[]')
      if (parsed && typeof parsed.length === 'number') {
        closed = parsed.filter(function (k) {
          return typeof k === 'string'
        }).slice(-MAX)
      }
    } catch (e) {
      closed = []
    }
    function save() {
      storeSet(KEY, JSON.stringify(closed.slice(-MAX)))
    }
    // 按 DOM 实际剩余条数重算：全关了就整条收起来（别留一条空白带）
    function sync() {
      var left = 0
      var rows = box.querySelectorAll('[data-xw-ann]')
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i]
        if (closed.indexOf(row.getAttribute('data-xw-ann')) >= 0) {
          row.style.display = 'none'
          continue
        }
        if (row.style.display !== 'none') left++
      }
      if (!left) box.style.display = 'none'
    }
    var buttons = box.querySelectorAll('[data-xw-ann-close]')
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].addEventListener('click', function () {
        var row = this.parentNode
        var key = row && row.getAttribute('data-xw-ann')
        if (key && closed.indexOf(key) < 0) {
          closed.push(key)
          save()
        }
        if (row) row.style.display = 'none'
        sync()
      })
    }
    if (closed.length) sync()
  })()

  /* ---------------- 访客统计打点（后台「统计」页，服务端见 src/stats.ts） ----------------
   * 只上报匿名访客 id / 路径 / 标题 / 来源域名，不碰 Cookie 不存 IP；
   * 页面带 <meta name="xw-stats" content="off">（后台关闭采集）时完全不发请求 */
  // 预渲染 / 预取（Speculation Rules，B24）中先不报：页面真被打开时才计入访客，
  // 否则 hover 一次就给一个没打开过的页面记一笔访客。老浏览器没有 prerendering 属性，
  // 走原路径（可见即上报）。
  var trackSent = false
  function sendTrack() {
    if (trackSent) return
    if (document.prerendering) {
      document.addEventListener('prerenderingchange', sendTrack)
      return
    }
    if (document.visibilityState !== 'visible') return
    if (/bot|crawl|spider|slurp/i.test(navigator.userAgent)) return
    if (document.querySelector('meta[name="xw-stats"][content="off"]')) return
    trackSent = true
    try {
      var vid = storeGet('xw-vid')
      if (!vid) {
        vid = Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
        // 隐私加固浏览器存不进去：storeSet 内部吞掉，本次用一次性 id，仅影响去重不影响上报
        storeSet('xw-vid', vid)
      }
      postJSON('/api/public/track', {
        p: (location.pathname + location.search).slice(0, 300),
        r: document.referrer,
        v: vid,
        t: document.title,
      }).catch(function () {})
    } catch (err) {
      /* 统计永不影响页面 */
    }
  }
  sendTrack()
})()
