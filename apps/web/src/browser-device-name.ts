export function browserDeviceName(ua = navigator.userAgent, touchPoints = navigator.maxTouchPoints): string {
  const platform = /iPad/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1) ? "iPadOS"
    : /iPhone|iPod/.test(ua) ? "iOS"
    : /Android/.test(ua) ? "Android"
    : /Windows/.test(ua) ? "Windows"
    : /CrOS/.test(ua) ? "ChromeOS"
    : /Macintosh|Mac OS X/.test(ua) ? "macOS"
    : /Linux/.test(ua) ? "Linux" : "未知系统";
  const browser = /Edg(?:A|iOS)?\//.test(ua) ? "Edge"
    : /OPR\/|OPiOS\//.test(ua) ? "Opera"
    : /SamsungBrowser\//.test(ua) ? "Samsung Internet"
    : /Firefox\/|FxiOS\//.test(ua) ? "Firefox"
    : /Chrome\/|CriOS\//.test(ua) ? "Chrome"
    : /Version\/.*Safari\//.test(ua) ? "Safari" : "浏览器";
  return `${platform} · ${browser}`;
}
