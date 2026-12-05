const demoContainer = document.querySelector('.demo-player')
const demoCover = document.querySelector('.demo-poster')
const demoPlay = document.querySelector('#demo-play')
const demoRetry = document.querySelector('#demo-retry')
const demoStatus = document.querySelector('#demo-status')
let player

function loadDogePlayer() {
  if (typeof window.DogePlayer === 'function') return Promise.resolve(window.DogePlayer)

  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = 'https://player.dogecloud.com/js/loader'
    const timer = setTimeout(fail, 12_000)
    function fail() {
      clearTimeout(timer)
      script.remove()
      reject(new Error('Player SDK unavailable'))
    }
    script.onerror = fail
    script.onload = () => {
      if (typeof window.DogePlayer !== 'function') return fail()
      clearTimeout(timer)
      resolve(window.DogePlayer)
    }
    document.head.append(script)
  })
}

async function setupDogePlayer() {
  const wasFocused = document.activeElement === demoRetry
  demoPlay.hidden = true
  demoRetry.hidden = true
  demoStatus.textContent = ''

  let readyTimer
  let failed = false
  function retry() {
    if (failed) return
    failed = true
    clearTimeout(readyTimer)
    try { player?.destroy?.() } catch { /* Restore the cover even if SDK cleanup fails. */ }
    player = null
    demoContainer.replaceChildren()
    demoCover.hidden = false
    demoPlay.hidden = true
    demoRetry.hidden = false
    demoStatus.textContent = '演示视频暂时无法播放，请稍后重试。'
    if (wasFocused) demoRetry.focus({ preventScroll: true })
  }

  try {
    const DogePlayer = await loadDogePlayer()
    readyTimer = setTimeout(retry, 16_000)
    player = new DogePlayer({
      container: demoContainer,
      userId: 418,
      vcode: 'ee70ecb8d5f05dd9',
      autoPlay: false,
      hasCover: true,
      pic: demoCover.src,
      coverBlur: false,
      events: {
        ready() {
          if (failed) return
          clearTimeout(readyTimer)
          demoCover.hidden = true
          demoPlay.hidden = false
          if (wasFocused) demoPlay.focus({ preventScroll: true })
        },
        play() {
          if (failed) return
          if (document.activeElement === demoPlay) demoContainer.focus({ preventScroll: true })
          demoPlay.hidden = true
        },
        error: retry,
      },
    })
  } catch {
    retry()
  }
}

demoPlay.addEventListener('click', () => player?.play())
demoRetry.addEventListener('click', setupDogePlayer)
void setupDogePlayer()
