let launchPromise = null;

export async function getChromiumLaunchOptions() {
  if (!launchPromise) {
    launchPromise = (async () => {
      const imported = await import('@sparticuz/chromium');
      const chromium = imported.default || imported;
      const executablePath = await chromium.executablePath();
      if (!executablePath) throw new Error('Chromium gagal diekstrak ke direktori sementara Render.');
      return {
        executablePath,
        args: [...(chromium.args || []), '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-zygote', '--renderer-process-limit=1'],
        headless: true
      };
    })().catch(error => {
      launchPromise = null;
      throw new Error('Runtime Chromium tidak siap: ' + String(error?.message || error));
    });
  }
  return launchPromise;
}
