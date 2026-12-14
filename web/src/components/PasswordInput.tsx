import { useState, type InputHTMLAttributes } from 'react';
import { useI18n } from '../i18n';

type PasswordInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>;

/** Password field with a show/hide visibility toggle. */
export function PasswordInput(props: PasswordInputProps) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  return (
    <div className="password-field">
      <input {...props} type={visible ? 'text' : 'password'} />
      <button
        type="button"
        className="password-toggle"
        aria-label={visible ? t('password.hideLabel') : t('password.showLabel')}
        aria-pressed={visible}
        onClick={() => setVisible((v) => !v)}
        title={visible ? t('password.hide') : t('password.show')}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
          <circle cx="12" cy="12" r="3" />
          <path className="eye-slash" d="M3 3l18 18" />
        </svg>
      </button>
    </div>
  );
}
