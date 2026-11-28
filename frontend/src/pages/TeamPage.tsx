// frontend/src/pages/TeamPage.tsx
// ==================================================================
// Zero Plus - Team Management Page
// محمية بـ team:view — ويحتاج team:manage للتعديل
//
// - التبويب الحالي محفوظ في الـ URL (?tab=members|groups|invites) بنفس نمط
//   SitePoliciesPage (useSearchParams + replace) — يعني فتح /team?tab=invites
//   مباشرة بيشتغل، والـ Reload بيرجع لنفس التبويب. قيمة غير معروفة → members.
// - الصفحة نفسها مبتعملش أي API calls: كل تبويب مسؤول عن Loading / Error /
//   Empty / Retry بتاعته، فتحميل تبويب أو فشله مبيمنعش باقي الصفحة.
// - بنعرض تبويب واحد بس في المرة (mount/unmount): كل دخول لتبويب بيجيب داتا
//   طازة، وده مقصود لأن التبويبات معتمدة على بعض (مجموعات الأعضاء، عدد
//   أعضاء كل مجموعة، مجموعات الدعوة) ومفيش cache/event مشترك في المشروع.
// ==================================================================

import type { ElementType } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Layers, Mail, Shield, Users } from 'lucide-react'

import { PageHeader, PageShell } from '../components/ui/kit'
import useAuthStore, {
  selectHasPermission,
  selectIsAuthenticated,
} from '../store/authStore'
import MembersTab from './team/MembersTab'
import GroupsTab from './team/GroupsTab'
import InvitesTab from './team/InvitesTab'

// ==================================================================
// Tab definitions
// ==================================================================

type TabId = 'members' | 'groups' | 'invites'

const TABS: {
  id: TabId
  labelKey: 'tabs.members' | 'tabs.groups' | 'tabs.invites'
  icon: ElementType
}[] = [
  { id: 'members', labelKey: 'tabs.members', icon: Users },
  { id: 'groups', labelKey: 'tabs.groups', icon: Layers },
  { id: 'invites', labelKey: 'tabs.invites', icon: Mail },
]

const DEFAULT_TAB: TabId = 'members'

function parseTab(value: string | null): TabId {
  return TABS.find((tab) => tab.id === value)?.id ?? DEFAULT_TAB
}

// ==================================================================
// Page
// ==================================================================

export default function TeamPage() {
  const { t } = useTranslation('team')
  const isAuthenticated = useAuthStore(selectIsAuthenticated)
  const canView = useAuthStore(selectHasPermission('team:view'))

  const [params, setParams] = useSearchParams()
  const activeTab = parseTab(params.get('tab'))

  const selectTab = (id: TabId) => {
    if (id === activeTab) return
    setParams({ tab: id }, { replace: true })
  }

  // ProtectedRoute handles redirect if not authenticated
  // But check permission here
  if (!canView && isAuthenticated) {
    return (
      <PageShell>
        <div className="flex min-h-[60vh] items-center justify-center">
          <div className="text-center">
            <Shield className="mx-auto mb-3 h-10 w-10 text-slate-600" />
            <p dir="auto" className="text-sm text-slate-500">
              {t('errors.noPermission')}
            </p>
          </div>
        </div>
      </PageShell>
    )
  }

  return (
    <PageShell>
      <PageHeader icon={Users} title={t('title')} subtitle={t('subtitle')} />

      {/* Tabs */}
      <div
        role="tablist"
        className="flex w-fit max-w-full gap-1.5 overflow-x-auto rounded-2xl border border-white/10 bg-[#0a1020]/70 p-1.5 backdrop-blur-xl"
      >
        {TABS.map(({ id, labelKey, icon: Icon }) => {
          const isActive = activeTab === id
          return (
            <button
              key={id}
              id={`team-tab-${id}`}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-controls="team-tabpanel"
              onClick={() => selectTab(id)}
              className={`flex shrink-0 items-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold transition-all duration-200 ${
                isActive
                  ? 'bg-cyan-500/20 text-cyan-200 ring-1 ring-cyan-400/30 shadow-sm'
                  : 'text-slate-400 hover:bg-white/5 hover:text-white'
              }`}
            >
              <Icon className={`h-4 w-4 ${isActive ? 'text-cyan-300' : 'text-slate-500'}`} />
              {t(labelKey)}
            </button>
          )
        })}
      </div>

      {/* Tab content — تبويب واحد بس متركّب في المرة */}
      <div id="team-tabpanel" role="tabpanel" aria-labelledby={`team-tab-${activeTab}`}>
        {activeTab === 'members' && <MembersTab />}
        {activeTab === 'groups' && <GroupsTab />}
        {activeTab === 'invites' && <InvitesTab />}
      </div>
    </PageShell>
  )
}
