// frontend/src/pages/landing/SetupIllustration.tsx
// ==================================================================
// Zero Plus — الرسم التوضيحي لمراحل التفعيل السريع (3-Minute Setup Rail)
// مسار بصري يوضح سهولة ربط الموقع وتفعيل الحماية خلال 3 دقائق فقط بدون تعديل كود
// ==================================================================

export function SetupFlowRail() {
  return (
    <div
      dir="ltr"
      className="relative mx-auto mb-10 h-10 max-w-4xl select-none overflow-hidden"
      aria-hidden="true"
    >
      <svg viewBox="0 0 800 40" fill="none" className="w-full h-full">
        <defs>
          <linearGradient id="setup-rail-grad" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="#0E7490" stopOpacity="0.4" />
            <stop offset="50%" stopColor="#0E7490" stopOpacity="0.8" />
            <stop offset="100%" stopColor="#4285F4" stopOpacity="0.4" />
          </linearGradient>
          <path id="setup-path" d="M 40 20 L 760 20" />
        </defs>

        {/* Base rail */}
        <line
          x1="40"
          y1="20"
          x2="760"
          y2="20"
          stroke="rgba(255,255,255,0.06)"
          strokeWidth="2"
        />
        <line
          x1="40"
          y1="20"
          x2="760"
          y2="20"
          stroke="url(#setup-rail-grad)"
          strokeWidth="2"
          strokeDasharray="8 12"
        ></line>

        {/* 5 Milestone Nodes */}
        {[0, 1, 2, 3, 4].map((i) => {
          const cx = 50 + i * 175;
          return (
            <g key={i}>
              <circle
                cx={cx}
                cy="20"
                r="11"
                fill="rgba(6,10,24,0.95)"
                stroke="rgba(14,116,144,0.5)"
                strokeWidth="1.5"
              />
              <circle cx={cx} cy="20" r="4" fill="#0E7490" />
            </g>
          );
        })}
      </svg>
    </div>
  );
}
