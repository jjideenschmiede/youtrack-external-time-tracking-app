import React from 'react';
import Icon from '@jetbrains/ring-ui-built/components/icon/icon';
import Tooltip from '@jetbrains/ring-ui-built/components/tooltip/tooltip';
import galaxyIcon from '@jetbrains/icons/galaxy';
import {t} from './i18n';

export const AiBadge: React.FC = () => (
  <span className="ett-chip ett-chip--ai" title={t('aiAssistedHint')}>{t('aiAssisted')}</span>
);

export const AiMark: React.FC = () => (
  <Tooltip title={`${t('aiAssisted')} · ${t('aiAssistedHint')}`} className="ett-ai-mark">
    <Icon glyph={galaxyIcon} width={12} height={12} aria-label={t('aiAssisted')}/>
  </Tooltip>
);
