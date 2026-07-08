// Переключение экранов. Один активный экран за раз — общий помощник для всех игр.
const SCREENS = ["hub", "home", "game", "lobby", "code-home", "code-lobby", "code-game",
  "build-home", "build-lobby", "build-game"];

export const showScreen = (id) =>
  SCREENS.forEach((s) => {
    const e = document.getElementById(s);
    if (e) e.classList.toggle("is-active", s === id);
  });
