import React from 'react';
import {t} from './i18n';

export const AiBadge: React.FC = () => (
  <span className="ett-chip ett-chip--ai" title={t('aiAssistedHint')}>{t('aiAssisted')}</span>
);
