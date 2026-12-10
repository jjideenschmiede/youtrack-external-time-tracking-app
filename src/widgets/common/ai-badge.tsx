import React from 'react';
import {t} from './i18n';

export const AiBadge: React.FC<{detail?: string}> = ({detail}) => (
  <span className="ett-chip ett-chip--ai" title={[detail, t('aiAssistedHint')].filter(Boolean).join(' · ')}>
    {t('aiAssisted')}
  </span>
);
