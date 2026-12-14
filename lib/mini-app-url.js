function asHttpsUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function resolveMiniAppUrl(configuredUrl, renderUrl, fallbackUrl) {
  const configured = asHttpsUrl(configuredUrl);
  const render = asHttpsUrl(renderUrl);
  return {
    url: configured || render || asHttpsUrl(fallbackUrl),
    invalidConfigured: Boolean(configuredUrl) && !configured,
  };
}

module.exports = { resolveMiniAppUrl };
