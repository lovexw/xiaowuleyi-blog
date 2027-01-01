/* 博客号前后台共用媒体工具（无构建链的经典脚本，挂到 globalThis.XWMedia）
 *
 * 前台：src/render.ts 在 site.js 之前输出 <script src="/media.js?v=…">；
 * 后台：public/admin/*.js 以副作用 import 引入同一份文件（按 ES 模块求值后仍写 globalThis），
 *       import map 给它的 URL 也挂上内容版本（src/assets.ts 的 VERSIONED_ASSET_PATHS）。
 *
 * 只放与 DOM 外壳无关的媒体逻辑：选文件、上传前图片压缩、视频容器归一化 / HEVC 探测 /
 * 元数据 / 封面帧、视频上传。前台发布框 / 前台卡片编辑 / 后台发布器共用这一份实现，
 * 改这里一处三处同时生效（此前三处各抄一份，策略已经漂移过一次）。 */
(function (root) {
  'use strict'

  /* ---------------- 上传前图片压缩与 WebP 转换 ----------------
   * JPEG/PNG/WebP 且「超阈值或最长边超 2000px」：先降尺寸再编码，优先转 WebP（质量 0.75——
   * WebP 压缩率高，0.75 已是业内通行的视觉无损甜点，比同画质 JPEG 约再省三成，透明不丢）；
   * 旧浏览器编码不了 WebP（toBlob 静默回退成 PNG）时按产物 type 识别后走 JPEG/PNG 口径
   * （质量 0.82）：非 PNG 一律 JPEG，透明 PNG 只缩尺寸不转格式；
   * GIF 动图会压丢帧原样直传；小且尺寸合规的图直通；产物不比原图小则用原图；失败回退原文件。 */
  var IMG_COMPRESS = { MAX_DIM: 2000, MIN_BYTES: 150 * 1024, WEBP_QUALITY: 0.75, FALLBACK_QUALITY: 0.82 }

  function hasAlphaSampled(bmp) {
    // 抽样画到 1x1 看平均透明度：不透明 PNG 转 JPEG 更划算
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

  // 动态 file input 必须先挂到 DOM 再 click：iOS Safari 对游离节点的选图器能打开、
  // 能选照片，但 change 不回填（文件永远回不到页面），上传静默失败且无任何提示——
  // 手机上「选了图却没动静」即此。挂 body 隐藏，读完文件 / 用户取消即摘除。
  function pickFiles(accept, multiple, onFiles) {
    var input = document.createElement('input')
    input.type = 'file'
    if (accept) input.accept = accept
    if (multiple) input.multiple = true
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

  root.XWMedia = {
    compressImage: compressImage,
    pickFiles: pickFiles,
    VIDEO_MAX_BYTES: VIDEO_MAX_BYTES,
    VIDEO_ACCEPT: VIDEO_ACCEPT,
    isVideoFile: isVideoFile,
    patchFtypBrand: patchFtypBrand,
    detectHevc: detectHevc,
    prepareVideo: prepareVideo,
    fmtSize: fmtSize,
    fmtDuration: fmtDuration,
    uploadVideo: uploadVideo,
    readVideoMeta: readVideoMeta,
    grabVideoPoster: grabVideoPoster,
  }
})(typeof globalThis !== 'undefined' ? globalThis : this)
