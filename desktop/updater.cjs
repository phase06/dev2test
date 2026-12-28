// Updates of the app from GitHub Releases, as one state for the window, the tray and quitting:
//   off          this build cannot update itself (run from source, or on Linux not as an AppImage)
//   idle         not checked yet
//   checking
//   current      no newer version
//   downloading  { version }
//   ready        { version }  downloaded; quitting or a restart installs it
//   available    { version }  this system cannot install it by itself; the user downloads it
//   failed       { message }  the next check tries again
exports.createUpdater = ({ autoUpdater, manual, onChange }) => {
  let state = { kind: autoUpdater.isUpdaterActive() ? 'idle' : 'off' };
  const set = (next) => onChange((state = next));
  autoUpdater.autoDownload = !manual;

  return {
    get state() { return state; },
    async check() {
      if (!['idle', 'current', 'failed'].includes(state.kind)) return;
      set({ kind: 'checking' });
      try {
        const { isUpdateAvailable, updateInfo: { version }, downloadPromise } = await autoUpdater.checkForUpdates();
        if (!isUpdateAvailable) return set({ kind: 'current' });
        if (manual) return set({ kind: 'available', version });
        set({ kind: 'downloading', version });
        await downloadPromise;
        set({ kind: 'ready', version });
      } catch (e) {
        // The library puts whole server answers and stacks into its messages.
        set({ kind: 'failed', message: String(e?.message ?? e).split('\n')[0].slice(0, 200) });
      }
    },
  };
};
