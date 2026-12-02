<template>
  <span class="assistant-avatar" aria-hidden="true">
    <span class="robot-antenna"></span>
    <span class="robot-face"><i></i><i></i></span>
  </span>
</template>

<style scoped>
.assistant-avatar {
  position: relative;
  display: inline-grid;
  flex: none;
  place-items: center;
  inline-size: 27px;
  block-size: 27px;
  border: 1px solid color-mix(in srgb, var(--primary) 36%, var(--border));
  border-radius: 50%;
  background: color-mix(in srgb, var(--primary) 14%, var(--bg-elev));
  color: color-mix(in srgb, var(--text) 85%, var(--primary));
}
.robot-antenna {
  position: absolute;
  top: 4px;
  left: calc(50% - 1px);
  width: 2px;
  height: 6px;
  background: currentColor;
}
.robot-antenna::before {
  position: absolute;
  inset: -1px auto auto -1px;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: currentColor;
  content: '';
}
.robot-face {
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  width: 17px;
  height: 12px;
  margin-top: 4px;
  border: 1.4px solid currentColor;
  border-radius: 4px;
  background: var(--bg-elev);
}
.robot-face i { width: 2px; height: 3px; border-radius: 3px; background: currentColor; }
</style>
