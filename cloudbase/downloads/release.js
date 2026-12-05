const version = document.querySelector('#version')
const download = document.querySelector('#download')
const releaseBase = document.currentScript?.dataset.releaseBase === '/updates/android/' ? '/updates/android/' : './'

async function loadRelease() {
  try {
    const response = await fetch(releaseBase + 'latest.json', { cache: 'no-store', redirect: 'error' })
    if (!response.ok) throw new Error()
    const release = await response.json()
    const { versionCode, versionName, size } = release
    if (!Number.isSafeInteger(versionCode) || versionCode <= 0 ||
        typeof versionName !== 'string' || !/^\d+(?:\.\d+){1,3}$/.test(versionName) ||
        !Number.isSafeInteger(size) || size <= 0) throw new Error()
    const name = 'WeShirt-v' + versionName + '-build' + versionCode + '.apk'
    download.href = releaseBase + name
    download.download = name
    version.textContent = 'v' + versionName + ' · ' + (size / (1024 * 1024)).toFixed(1) + ' MB'
    download.hidden = false
  } catch {
    version.textContent = '暂时无法读取发行版本，刷新页面后重试。'
  }
}

loadRelease()

function setupDemoPlayer() {
  const button = document.querySelector('#demo-play')
  const player = document.querySelector('#demo-video')
  const action = document.querySelector('#demo-action')
  const status = document.querySelector('#demo-status')
  if (!button || !player || !action || !status) return

  function showRetry(message, restoreFocus = false) {
    player.hidden = true
    if (player.hasAttribute('src')) {
      player.removeAttribute('src')
      player.load()
    }
    action.textContent = '重试播放'
    status.textContent = message
    button.hidden = false
    button.disabled = false
    if (restoreFocus) button.focus({ preventScroll: true })
  }

  player.addEventListener('error', () => {
    if (!player.hidden) showRetry('视频加载失败，请重试。', document.activeElement === player)
  })
  button.addEventListener('click', async () => {
    const restoreFocus = document.activeElement === button
    button.disabled = true
    action.textContent = '正在准备视频…'
    status.textContent = ''
    try {
      const response = await fetch('/api/public-demo/play', {
        method: 'POST', mode: 'same-origin', cache: 'no-store', redirect: 'error',
      })
      if (response.status === 429) {
        showRetry('播放请求较多，请稍后重试。', restoreFocus)
        return
      }
      if (!response.ok) throw new Error()
      const { url } = await response.json()
      if (typeof url !== 'string' || !url.startsWith('/media/demo/')) throw new Error()
      const media = new URL(url, location.origin)
      if (media.origin !== location.origin || !media.pathname.startsWith('/media/demo/')) throw new Error()
      button.hidden = true
      player.hidden = false
      player.src = media.href
      if (restoreFocus) player.focus({ preventScroll: true })
      // Some mobile browsers require a second gesture after the handshake.
      player.play().catch(() => {})
    } catch {
      showRetry('暂时无法播放演示视频，请稍后重试。', restoreFocus)
    } finally {
      button.disabled = false
    }
  })
}

setupDemoPlayer()
