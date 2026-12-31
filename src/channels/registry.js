import { enrichChannelActivities } from '../core/scheduler/activity-catalog.js';
import { createWorkBuddyCnChannel } from './workbuddy-cn/index.js';
import { createWorkBuddyIntlChannel } from './workbuddy-intl/index.js';
import { createZCodeCnChannel } from './zcode-cn/index.js';
import { createZCodeIntlChannel } from './zcode-intl/index.js';
import { createRaccoonChannel } from './raccoon/index.js';
import { createTraeChannel } from './trae/index.js';
import { createModelScopeCnChannel } from './modelscope-cn/index.js';
import { createQoderCnChannel } from './qoder-cn/index.js';
import { createQoderIntlChannel } from './qoder-intl/index.js';
import { createDoubaoChannel } from './doubao/index.js';
import { createDoubaoWorkChannel } from './doubao-work/index.js';
import { createAwsQuickChannel } from './aws-quick/index.js';
import { createPhanthyWorkChannel } from './phanthy-work/index.js';
import { createCodexChannel } from './codex/index.js';
import { createMuseChannel } from './muse/index.js';
import { createMuseAiChannel } from './muse-ai/index.js';
import { createCustomApiChannel } from './custom-api/index.js';
export function createChannelRegistry(transport) {
    const raw = {
        'workbuddy-cn': createWorkBuddyCnChannel(transport),
        'workbuddy-intl': createWorkBuddyIntlChannel(transport),
        'zcode-cn': createZCodeCnChannel(transport),
        'zcode-intl': createZCodeIntlChannel(transport),
        raccoon: createRaccoonChannel(transport),
        trae: createTraeChannel(transport),
        'modelscope-cn': createModelScopeCnChannel(transport),
        'qoder-cn': createQoderCnChannel(transport),
        'qoder-intl': createQoderIntlChannel(transport),
        doubao: createDoubaoChannel(transport),
        'doubao-work': createDoubaoWorkChannel(transport),
        'aws-quick': createAwsQuickChannel(transport),
        'phanthy-work': createPhanthyWorkChannel(transport),
        codex: createCodexChannel(transport),
        muse: createMuseChannel(transport),
        'muse-ai': createMuseAiChannel(transport),
        'custom-api': createCustomApiChannel(transport),
    };
    for (const pod of Object.values(raw)) {
        enrichChannelActivities(pod);
    }
    for (const pod of Object.values(raw)) {
        if (!pod || !pod.meta)
            continue;
        if (!Array.isArray(pod.meta.activities))
            pod.meta.activities = [];
        if (!Array.isArray(pod.meta.defaultModels))
            pod.meta.defaultModels = [];
    }
    return raw;
}
