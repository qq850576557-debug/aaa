const store = require('../../fixture-store');
const ownerSession = require('../../owner-session');
const { go, back, routes, startPreview, reminderProjectId, reminderQuery } = require('../../preview');
const { setChanged } = require('../../../lib/page-data');

const statuses = [
  { id: 'pending', label: '待采购' },
  { id: 'bought', label: '已下单' },
  { id: 'complete', label: '已到货' },
];
const valid = (state) => statuses.some(({ id }) => id === state);

Page({
  data: {
    ready: false,
    statusTop: 24,
    state: 'pending',
    overdueOnly: false,
    statuses,
    loading: true,
    error: '',
    rows: [],
    project: null,
    reminderProject: '',
  },
  onLoad(options = {}) {
    const target = reminderProjectId(options.reminderProject);
    if (target && ownerSession.unified()) {
      if (startPreview(this)) this.setData({ reminderProject: target });
      return;
    }
    if (!store.open(this)) return;
    if (options.overdue === '1') this.setData({ overdueOnly: true });
    else if (valid(options.state)) this.setData({ state: options.state });
  },
  onShow() {
    if (!this.data.ready) return;
    if (this.data.reminderProject) return this.openReminderProject();
    if (store.isVerified()) {
      if (!this.data.project) this.setData({ loading: true, error: '' });
      return store.refreshVerified().then(
        () => this.renderSnapshot(),
        (error) => {
          if (!store.isVerified()) {
            this.setData({ project: null, rows: [], loading: false, error: error.message });
            wx.reLaunch({ url: '/owner-login/pages/welcome/index' });
          } else if (!this.data.project) this.setData({ loading: false, error: error.message });
          else if (store.snapshot().project.id !== this.data.project.id) this.renderSnapshot();
        },
      );
    }
    this.renderSnapshot();
  },
  async openReminderProject() {
    const target = this.data.reminderProject;
    this.setData({ project: null, rows: [], loading: true, error: '' });
    try {
      const identity = await ownerSession.session();
      if (!identity) {
        wx.reLaunch({ url: routes.welcome + reminderQuery(target) });
        return;
      }
      if (!identity.purchasesEnabled || !identity.projects.some(({ id }) => id === target))
        throw Error('该住宅暂不可访问，请联系春茉');
      store.beginVerified(identity, true);
      store.choose(target);
      await store.refreshPurchases();
      this.renderSnapshot();
    } catch (error) {
      if (error.statusCode === 401) {
        store.end();
        wx.reLaunch({ url: routes.welcome + reminderQuery(target) });
      } else this.setData({ project: null, rows: [], loading: false, error: error.message });
    }
  },
  onPullDownRefresh() {
    return Promise.resolve(this.onShow()).finally(() => wx.stopPullDownRefresh());
  },
  renderSnapshot() {
    try {
      const { project, groups } = store.snapshot();
      setChanged(this, {
        project,
        statuses: statuses.map((status) => ({ ...status, count: groups[status.id].length })),
        rows: this.data.overdueOnly
          ? groups.pending.filter(({ overdue }) => overdue)
          : groups[this.data.state],
        loading: false,
        error: '',
      });
    } catch (error) {
      this.setData({ project: null, rows: [], loading: false, error: error.message });
    }
  },
  showState(event) {
    const { state } = event.currentTarget.dataset;
    if (valid(state) && this.data.state !== state) {
      this.setData({ state });
      this.renderSnapshot();
    }
  },
  retry() {
    store.retry();
    this.onShow();
  },
  openPurchase(event) {
    go('purchase', '?id=' + encodeURIComponent(event.currentTarget.dataset.id));
  },
  back() {
    back();
  },
});
