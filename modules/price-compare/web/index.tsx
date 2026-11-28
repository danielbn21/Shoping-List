import type { Host, ListTabProps, ManageSectionProps, ToolbarProps } from '../../../web/src/host';
import { setHost, t, effectiveCurrency } from './sdk';
import CompareTab from './CompareTab';
import CompareSettings from './CompareSettings';
import ModuleConfig from './ModuleConfig';
import Warm from './Warm';
import AiSettings from './AiSettings';

// Store prices are Israeli, so the comparison is hidden for people whose currency is not the shekel.
const israeli = ({ me }: { me: any }) => effectiveCurrency(me) === 'ILS';

export default function register(host: Host) {
  setHost(host);
  host.slots.add('list.tab', { id: 'compare', title: () => t('tabCompare'), order: 10, visible: israeli, component: (p: ListTabProps) => <CompareTab data={p.data} reload={p.reload} /> });
  // Opening Shop (the screen after signing in) quietly checks whether prices and deals are due; opening Compare does the same by loading the comparison.
  host.slots.add('shop.toolbar', { id: 'warm', title: () => t('tabCompare'), order: 90, visible: israeli, component: (p: ToolbarProps) => <Warm listId={p.data.list.id} /> });
  host.slots.add('manage.section', { id: 'compare', title: () => t('tabCompare'), order: 10, visible: israeli, component: (p: ManageSectionProps) => <CompareSettings data={p.data} reload={p.reload} /> });
  host.slots.add('settings.section', { id: 'ai', title: () => t('aiTitle'), order: 30, visible: israeli, component: () => <AiSettings /> });
  // One configuration panel, opened with the Configure button of this module in Admin > Modules (the portals section used to be in Settings).
  host.slots.add('admin.section', { id: 'config', title: () => t('tabCompare'), component: () => <ModuleConfig /> });
}
