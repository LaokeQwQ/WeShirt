const version = document.querySelector('#version')
const download = document.querySelector('#download')
const iosVersion = document.querySelector('#ios-version')
const iosDownload = document.querySelector('#ios-download')
const iosHint = document.querySelector('#ios-hint')
const iosGuide = document.querySelector('#ios-guide')
const scriptDataset = document.currentScript?.dataset
const releaseBase = scriptDataset?.releaseBase === '/updates/android/' ? '/updates/android/' : './'
const iosReleaseBase = scriptDataset?.iosReleaseBase === '/updates/ios/' ? '/updates/ios/' : '../updates/ios/'

function isAllowedHttpsUrl(value, expectedHost) {
  if (typeof value !== 'string' || !value) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' && parsed.host === expectedHost
  } catch {
    return false
  }
}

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

async function loadIosRelease() {
  if (!iosVersion || !iosDownload) return
  try {
    const response = await fetch(iosReleaseBase + 'latest.json', { cache: 'no-store', redirect: 'error' })
    if (!response.ok) throw new Error()
    const release = await response.json()
    const versionText = typeof release.version === 'string' && /^\d+(?:\.\d+){1,3}$/.test(release.version)
      ? release.version : ''
    const minOs = typeof release.minOs === 'string' && /^\d+(?:\.\d+){0,2}$/.test(release.minOs)
      ? release.minOs : '18.0'
    const testflightUrl = isAllowedHttpsUrl(release.testflightUrl, 'testflight.apple.com')
      ? release.testflightUrl : ''
    const githubUrl = isAllowedHttpsUrl(release.githubReleaseUrl, 'github.com')
      ? release.githubReleaseUrl : ''
    const fileName = typeof release.fileName === 'string' && /^WeShirt-[A-Za-z0-9._-]+\.ipa$/.test(release.fileName)
      ? release.fileName : ''
    const size = Number.isSafeInteger(release.size) && release.size > 0 ? release.size : 0

    if (testflightUrl) {
      iosDownload.href = testflightUrl
      iosDownload.removeAttribute('download')
      iosDownload.target = '_blank'
      iosDownload.rel = 'noopener noreferrer'
      iosDownload.textContent = '通过 TestFlight 下载'
      iosVersion.textContent = (versionText ? 'v' + versionText + ' · ' : '') + 'TestFlight · iOS ' + minOs + '+'
      iosDownload.hidden = false
      if (iosHint) {
        iosHint.textContent = '点击上方按钮跳转至苹果官方 TestFlight 加入公测并安装。'
        iosHint.hidden = false
      }
      if (iosGuide) {
        iosGuide.textContent = ''
        const step1 = document.createElement('li')
        step1.append('先在 iPhone 上前往 App Store 安装苹果官方 ')
        const tfAppLink = document.createElement('a')
        tfAppLink.href = 'https://apps.apple.com/app/testflight/id899247664'
        tfAppLink.target = '_blank'
        tfAppLink.rel = 'noopener noreferrer'
        tfAppLink.textContent = 'TestFlight'
        step1.append(tfAppLink, '。')

        const step2 = document.createElement('li')
        step2.textContent = '点击上方「通过 TestFlight 下载」按钮跳转至 TestFlight（微信内请先点右上角在浏览器中打开）。'

        const step3 = document.createElement('li')
        step3.textContent = '在 TestFlight 中点击「接受」并「安装」即可使用 WeShirt。'

        iosGuide.append(step1, step2, step3)
        iosGuide.hidden = false
      }
      return
    }

    if (fileName && size > 0) {
      iosDownload.href = iosReleaseBase + fileName
      iosDownload.download = fileName
      iosDownload.textContent = release.signed === true ? '下载 IPA' : '下载 IPA（未签名）'
      iosVersion.textContent = (versionText ? 'v' + versionText + ' · ' : '') +
        (size / (1024 * 1024)).toFixed(1) + ' MB · iOS ' + minOs + '+'
      iosDownload.hidden = false

      if (iosHint) {
        iosHint.textContent = '未签名安装包，下载后请用 Sideloadly、SideStore、AltStore 或自备证书签名安装。'
        if (githubUrl) {
          iosHint.append(' 也可前往 ')
          const link = document.createElement('a')
          link.href = githubUrl
          link.target = '_blank'
          link.rel = 'noopener noreferrer'
          link.textContent = 'GitHub Releases'
          iosHint.append(link, ' 获取。')
        }
        iosHint.hidden = false
      }
      return
    }

    iosVersion.textContent = 'TestFlight 公测审核中，请稍后再试。'
  } catch {
    iosVersion.textContent = '暂时无法读取 iOS 发行版本，刷新页面后重试。'
  }
}

loadRelease()
loadIosRelease()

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
