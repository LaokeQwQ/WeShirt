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

const wechatGuide = document.querySelector('#wechat-download-guide')
if (wechatGuide && /MicroMessenger/i.test(navigator.userAgent)) {
  document.querySelector('.platforms').addEventListener('click', event => {
    if (!event.target.closest('a[download]')) return
    event.preventDefault()
    if (wechatGuide.open) return
    if (typeof wechatGuide.showModal === 'function') {
      wechatGuide.showModal()
    } else {
      wechatGuide.setAttribute('open', '')
      wechatGuide.querySelector('button').focus()
    }
  })
  wechatGuide.querySelector('form').addEventListener('submit', event => {
    if (typeof wechatGuide.close === 'function') return
    event.preventDefault()
    wechatGuide.removeAttribute('open')
    download.focus()
  })
}
