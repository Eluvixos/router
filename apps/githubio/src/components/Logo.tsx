import React from 'react';

interface LogoProps {
  className?: string;
  showText?: boolean;
  size?: 'sm' | 'md' | 'lg';
}

export function Logo({ className = '', showText = true, size = 'md' }: LogoProps) {
  const iconSizes = {
    sm: 'w-6 h-6',
    md: 'w-7 h-7',
    lg: 'w-10 h-10',
  };

  const textSizes = {
    sm: 'text-base tracking-[0.22em]',
    md: 'text-lg tracking-[0.24em]',
    lg: 'text-2xl tracking-[0.22em]',
  };

  return (
    <div className={`flex items-center gap-2.5 select-none ${className}`}>
      <div className={`relative ${iconSizes[size]} shrink-0 flex items-center justify-center`}>
        <svg viewBox="0 0 40 40" className="w-full h-full" fill="none" aria-hidden="true">
          <circle cx="20" cy="20" r="16" stroke="#e2b857" strokeWidth="1.2" strokeOpacity="0.85" />
          <polygon points="20,4 36,20 20,36 4,20" stroke="#e2b857" strokeWidth="1.2" />
          <polygon points="20,10 30,20 20,30 10,20" stroke="#28e5ff" strokeWidth="1" strokeOpacity="0.85" />
          <path d="M20 2V7M20 33V38M2 20H7M33 20H38" stroke="#e2b857" strokeWidth="1.2" />
          <circle cx="20" cy="20" r="2.2" fill="#28e5ff" />
        </svg>
      </div>

      {showText && (
        <span
          className={`font-display font-bold uppercase text-[#f2edd9] leading-none ${textSizes[size]}`}
        >
          ELUVIX
        </span>
      )}
    </div>
  );
}

export default Logo;
