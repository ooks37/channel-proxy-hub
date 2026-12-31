import { enrichChannelActivities } from '../core/scheduler/activity-catalog.js';
import { createWorkBuddyCnChannel } from './workbuddy-cn/index.js';
import { createWorkBuddyIntlChannel } from './workbuddy-intl/index.js';
import { createZCodeCnChannel } from './zcode-cn/index.js';
import { createZCodeIntlChannel } from './zcode-intl/index.js';
import { createAutoClawCnChannel } from './autoclaw-cn/index.js';
import { createAutoClawIntlChannel } from './autoclaw-intl/index.js';
import { createRaccoonChannel } from './raccoon/index.js';
import { createTraeChannel } from './trae/index.js';
import { createModelScopeCnChannel } from './modelscope-cn/index.js';
import { createModelScopeIntlChannel } from './modelscope-intl/index.js';
import { createQoderCnChannel } from './qoder-cn/index.js';
import { createQoderIntlChannel } from './qoder-intl/index.js';
import { createCodeArtsChannel } from './codearts/index.js';
import { createLoomyChannel } from './loomy/index.js';
import { createOpenCodeChannel } from './opencode/index.js';
import { createOfficeAceChannel } from './officeace/index.js';
import { createDoubaoChannel } from './doubao/index.js';
import { createDoubaoWorkChannel } from './doubao-work/index.js';
import { createStepCodeChannel } from './stepcode/index.js';
import { createKimiWorkChannel } from './kimi-work/index.js';
import { createKiroChannel } from './kiro/index.js';
import { createAwsQuickChannel } from './aws-quick/index.js';
import { createPhanthyWorkChannel } from './phanthy-work/index.js';
import { createBohriumChannel } from './bohrium/index.js';
import { createCodexChannel } from './codex/index.js';
import { createGeminiChannel } from './gemini/index.js';
import { createAntigravityChannel } from './antigravity/index.js';
import { createMuseChannel } from './muse/index.js';
import { createGitHubCopilotChannel } from './github-copilot/index.js';
import { createMiniMaxCodeCnChannel } from './minimax-code-cn/index.js';
import { createMiniMaxCodeIntlChannel } from './minimax-code-intl/index.js';
import { createMoBookChannel } from './mobook/index.js';
import { createMeooChannel } from './meoo/index.js';
import { createBailuCodeChannel } from './bailucode/index.js';
import { createOpenDesignChannel } from './opendesign/index.js';
import { createClineChannel } from './cline/index.js';
import { createFactoryChannel } from './factory/index.js';
import { createNousChannel } from './nous/index.js';
import { createJimengChannel } from './jimeng/index.js';
import { createMuseAiChannel } from './muse-ai/index.js';
import { createCustomApiChannel } from './custom-api/index.js';
export function createChannelRegistry(transport) {
    const raw = {
        'workbuddy-cn': createWorkBuddyCnChannel(transport),
        'workbuddy-intl': createWorkBuddyIntlChannel(transport),
        'zcode-cn': createZCodeCnChannel(transport),
        'zcode-intl': createZCodeIntlChannel(transport),
        'autoclaw-cn': createAutoClawCnChannel(transport),
        'autoclaw-intl': createAutoClawIntlChannel(transport),
        raccoon: createRaccoonChannel(transport),
        trae: createTraeChannel(transport),
        'modelscope-cn': createModelScopeCnChannel(transport),
        'modelscope-intl': createModelScopeIntlChannel(transport),
        'qoder-cn': createQoderCnChannel(transport),
        'qoder-intl': createQoderIntlChannel(transport),
        codearts: createCodeArtsChannel(transport),
        loomy: createLoomyChannel(transport),
        opencode: createOpenCodeChannel(transport),
        officeace: createOfficeAceChannel(transport),
        doubao: createDoubaoChannel(transport),
        'doubao-work': createDoubaoWorkChannel(transport),
        stepcode: createStepCodeChannel(transport),
        'kimi-work': createKimiWorkChannel(transport),
        kiro: createKiroChannel(transport),
        'aws-quick': createAwsQuickChannel(transport),
        'phanthy-work': createPhanthyWorkChannel(transport),
        bohrium: createBohriumChannel(transport),
        codex: createCodexChannel(transport),
        gemini: createGeminiChannel(transport),
        antigravity: createAntigravityChannel(transport),
        muse: createMuseChannel(transport),
        'github-copilot': createGitHubCopilotChannel(transport),
        'minimax-code-cn': createMiniMaxCodeCnChannel(transport),
        'minimax-code-intl': createMiniMaxCodeIntlChannel(transport),
        mobook: createMoBookChannel(transport),
        meoo: createMeooChannel(transport),
        bailucode: createBailuCodeChannel(transport),
        opendesign: createOpenDesignChannel(transport),
        cline: createClineChannel(transport),
        factory: createFactoryChannel(transport),
        nous: createNousChannel(transport),
        jimeng: createJimengChannel(transport),
        'muse-ai': createMuseAiChannel(transport),
        'custom-api': createCustomApiChannel(transport),
    };
    for (const pod of Object.values(raw)) {
        enrichChannelActivities(pod);
    }
    // Defensive: the SPA 反代专区 card renders meta.activities.length /
    // meta.defaultModels.length; normalize so a pod omitting them cannot crash
    // the whole channel grid.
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
