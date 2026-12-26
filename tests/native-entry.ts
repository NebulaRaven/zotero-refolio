import '../src/index.ts';
import { spRenameTags, spRemoveTags } from '../src/core/tags.ts';
import { spGraphLabel } from '../src/core/graph.ts';
import { spDisplayDate } from '../src/core/dates.ts';
import { import_dayjs } from '../src/upstream/features/item-tree/itemTree.ts';
import { getPref, setPref } from '../src/upstream/utils/prefs.ts';
import { registerShortcut, easyScholar, updatePublicationTags } from '../src/upstream/utils/base.ts';
import { spGetJournalLookup, spGetAutomaticJournalRanks } from '../src/app/journalLookup.ts';
import { spGetJournalRanks } from '../src/app/manualRanks.ts';
import { getString } from '../src/upstream/utils/locale.ts';
import { spFeatureDefinitions } from '../src/core/features.ts';
import { migrateReadingTime } from '../src/upstream/features/workspace/prompt.ts';
import { version } from '../src/upstream/config.ts';
import { spGetCitationGraph, spEditCitation, spConfirmCitationUpdate } from '../src/app/citations.ts';
import { getCollectionRowItemCount } from '../src/upstream/features/collections/collectionItemCountData.ts';

interface DayjsValue { format(template: string): string; local(): DayjsValue; utcOffset(minutes: number): DayjsValue; }
export const nativeSmoke = { spRenameTags, spRemoveTags, spGraphLabel, spDisplayDate,
  migrateReadingTime, getPref, setPref, easyScholar, updatePublicationTags, registerShortcut, spGetJournalLookup, spGetAutomaticJournalRanks,
  spGetJournalRanks, spGetCitationGraph, spEditCitation, spConfirmCitationUpdate, getCollectionRowItemCount, getString, spFeatureDefinitions, version,
  dayjs: import_dayjs.default as { utc(value: unknown): DayjsValue } };
(addon.api as typeof addon.api & { __nativeSmoke: typeof nativeSmoke }).__nativeSmoke = nativeSmoke;
