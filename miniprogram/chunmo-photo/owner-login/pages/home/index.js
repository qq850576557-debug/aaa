const { withUi } = require('../../ui-tuning');
const store = require('../../fixture-store');
const ownerSession = require('../../owner-session');
const subscription = require('../../reminder-subscription');
const { setChanged } = require('../../../lib/page-data');
const { go, routes } = require('../../preview');

function scheduleDate(due, today) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(due);
  if (!match) return due;
  const [, year, month, day] = match;
  return '预计 ' + (year === today.slice(0, 4) ? '' : year + '年') + month + '月' + day + '日';
}

Page(
  withUi('home', {
    data: {
      ready: false,
      statusTop: 24,
      capsuleStyle: '',
      loading: true,
      error: '',
      project: null,
      canSwitch: false,
      pendingCount: 0,
      boughtCount: 0,
      overdueCount: 0,
      totalCount: 0,
      recent: [],
      activeTab: 'home',
      profileMounted: false,
      refreshingTab: '',
      reminderGuide: null,
      reminderGuideBusy: false,
      reminderGuideDone: false,
      reminderGuideFeedback: '',
    },
    onLoad() {
      store.open(this);
      if (!this.data.ready) return;
      this.stopWatching = store.watchScope(() => {
        if (!store.isVerified()) {
          this.setData({
            project: null,
            recent: [],
            pendingCount: 0,
            boughtCount: 0,
            totalCount: 0,
            overdueCount: 0,
            profileMounted: false,
            reminderGuide: null,
            ready: false,
          });
          return;
        }
        this.renderSnapshot();
        this.profile()?.renderSnapshot();
      });
      const capsule = wx.getMenuButtonBoundingClientRect?.();
      if (Number.isFinite(capsule?.left) && capsule.left > 0)
        this.setData({ capsuleStyle: `--home-capsule-left: ${capsule.left}px;` });
    },
    onShow() {
      this.shown = true;
      if (this.data.ready) return Promise.resolve(this.refresh(true)).then(() => this.offerReminderGuide());
    },
    onHide() {
      this.shown = false;
    },
    onUnload() {
      this.stopWatching?.();
      this.unloaded = true;
    },
    async offerReminderGuide() {
      const owner = store.ownerIdentity()?.id;
      if (this.data.reminderGuide && (!store.remindersEnabled() || owner !== this.reminderGuideOwner))
        this.setData({ reminderGuide: null });
      if (!owner || this.data.reminderGuide || this.readingReminderGuide ||
          !this.canOfferReminderGuide() || subscription.guideSeen(owner)) return;
      this.readingReminderGuide = true;
      try {
        const status = await ownerSession.reminderStatus();
        if (!this.canOfferReminderGuide() || owner !== store.ownerIdentity()?.id ||
            !status.enabled || !status.templateId || subscription.guideSeen(owner)) return;
        subscription.markGuideSeen(owner);
        if (status.quota > 0) return;
        this.reminderGuideOwner = owner;
        this.setData({
          reminderGuide: { templateId: status.templateId, mock: status.mode === 'mock', testable: status.testable === true },
          reminderGuideBusy: false,
          reminderGuideDone: false,
          reminderGuideFeedback: '',
        });
      } catch {
        // A failed background check can be retried without interrupting the owner's work.
      } finally {
        this.readingReminderGuide = false;
      }
    },
    canOfferReminderGuide() {
      return !this.unloaded && this.shown && this.data.ready && this.data.activeTab === 'home' && store.remindersEnabled();
    },
    dismissReminderGuide() {
      if (!this.data.reminderGuideBusy) this.setData({ reminderGuide: null });
    },
    blockReminderScroll() {},
    async enableReminderGuide() {
      const { reminderGuide: guide, reminderGuideBusy, reminderGuideDone } = this.data;
      const owner = this.reminderGuideOwner;
      const current = () => !this.unloaded && store.remindersEnabled() && owner === store.ownerIdentity()?.id;
      if (!guide || reminderGuideBusy || reminderGuideDone || !current()) return;
      this.setData({ reminderGuideBusy: true, reminderGuideFeedback: '' });
      try {
        if (!guide.mock) await subscription.requestConsent(guide.templateId);
        if (!current()) return;
        await subscription.record(owner, guide.templateId);
        if (!current()) return;
        if (!guide.testable) {
          this.setData({ reminderGuide: null });
          wx.showToast({ title: '已开启一次采购提醒', icon: 'none' });
          return;
        }
        this.setData({ reminderGuideFeedback: '正在检查采购事项…' });
        let feedback;
        try {
          const { result } = await ownerSession.testReminder();
          feedback = subscription.testFeedback(result, guide.mock);
        } catch (error) {
          feedback = `授权已登记。测试检查未完成。${error.message || '可从「我的 → 采购提醒」再检查。'}`;
        }
        if (current()) this.setData({ reminderGuideDone: true, reminderGuideFeedback: feedback });
      } catch (error) {
        if (current()) this.setData({ reminderGuideFeedback: error.message || '授权请求失败，请稍后重试' });
      } finally {
        if (!this.unloaded) this.setData({ reminderGuideBusy: false });
      }
    },
    profile() {
      return this.selectComponent?.('#owner-profile');
    },
    refresh(force = false) {
      if (this.reading) return this.reading;
      const verified = store.isVerified();
      if (!verified) {
        this.renderSnapshot();
        return;
      }
      this.reading = store
        .refreshVerified()
        .then(() => {
          if (this.unloaded) return;
          this.renderSnapshot();
          const profile = this.profile();
          profile?.renderSnapshot();
          if (this.data.activeTab === 'profile') return profile?.refreshDesign(force);
        })
        .catch((error) => {
          if (this.unloaded) return;
          if (verified && !store.isVerified()) {
            this.expired();
          } else if (!this.data.project) {
            this.setData({ loading: false, error: error.message });
          } else if (this.data.project.id !== store.projectContext().project.id) {
            this.renderSnapshot();
            this.profile()?.renderSnapshot();
          }
        })
        .finally(() => {
          this.lastRead = Date.now();
          this.reading = null;
        });
      return this.reading;
    },
    onHomeScroll({ detail }) {
      setChanged(this, { scrolled: detail.scrollTop > 0 });
    },
    async refreshPane() {
      const tab = this.data.activeTab;
      this.setData({ refreshingTab: tab });
      try {
        await this.refresh(true);
      } finally {
        this.setData({ refreshingTab: '' });
      }
    },
    onPullDownRefresh() {
      return this.refreshPane().finally(() => wx.stopPullDownRefresh());
    },
    changeTab(event) {
      this.showTab(event.detail.tab);
    },
    expired() {
      wx.reLaunch({ url: routes.welcome });
    },
    revalidate() {
      void this.refresh(true);
    },
    showTab(tab, switchOpen = false) {
      if (!this.data.ready) return;
      if (tab === this.data.activeTab && !switchOpen) return;
      this.setData(
        { activeTab: tab, profileMounted: this.data.profileMounted || tab === 'profile' },
        () => {
          const profile = this.profile();
          if (tab === 'profile') {
            if (switchOpen) profile?.showProjects();
            void profile?.refreshDesign();
          }
          // The native scroll views stay mounted. A burst of taps shares validation.
          if (!this.lastRead || Date.now() - this.lastRead >= 1500) void this.refresh();
          if (tab === 'home') void this.offerReminderGuide();
        },
      );
    },
    showHome() {
      this.showTab('home');
    },
    residenceChanged() {
      this.renderSnapshot();
      this.profile()?.renderSnapshot();
      this.setData({ activeTab: 'home', scrolled: false, homeScrollTarget: -1 }, () => {
        this.setData({ homeScrollTarget: 0 });
      });
      if (this.reading) void this.reading.then(() => this.refresh(true));
      else void this.refresh(true);
    },
    renderSnapshot() {
      try {
        const { project, projects, groups, today } = store.snapshot();
        setChanged(this, {
          project,
          canSwitch: projects.length > 1,
          pendingCount: groups.pending.length,
          boughtCount: groups.bought.length,
          overdueCount: groups.pending.filter(({ overdue }) => overdue).length,
          totalCount: groups.pending.length + groups.bought.length + groups.complete.length,
          recent: groups.pending.map((item) => ({
            ...item,
            homeDate: scheduleDate(item.due, today),
          })),
          error: '',
          loading: false,
        });
      } catch (error) {
        this.setData({ project: null, recent: [], loading: false, error: error.message });
      }
    },
    retry() {
      store.retry();
      this.onShow();
    },
    pending() {
      go('purchases', '?state=pending');
    },
    overdue() {
      go('purchases', '?overdue=1');
    },
    bought() {
      go('purchases', '?state=bought');
    },
    openPurchase(event) {
      go('purchase', '?id=' + encodeURIComponent(event.currentTarget.dataset.id));
    },
    switchResidence() {
      if (this.data.canSwitch) this.showTab('profile', true);
    },
  }),
);
