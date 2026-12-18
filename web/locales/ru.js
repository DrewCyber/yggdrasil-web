// Русские строки интерфейса. Ключ — путь через точку до текста: из страницы
// как data-i18n="peers.add", из app.js как t("peers.add"); {name} подставляется
// из параметров t(). Держите этот файл в соответствии с en.js: отсутствующий
// ключ берётся из английского.
window.yggdrasilLocales = window.yggdrasilLocales || {};
window.yggdrasilLocales.ru = {
  title: "Yggdrasil Web",

  status: {
    loading: "загружаем wasm…",
    loadingProgress: "загружаем wasm… {loaded} из {total} МБ, {percent}%",
    loadingUnknown: "загружаем wasm… {loaded} МБ",
    ready: "wasm готов",
    failed: "ошибка загрузки wasm: {error}",
    exited: "wasm завершил работу",
    exitedWithError: "wasm завершил работу: {error}",
  },

  node: {
    title: "Нода",
    address: "Адрес",
    subnet: "Подсеть",
    publicKey: "Публичный ключ",
    sessions: "Сессии / пути",
    start: "Запустить",
    stop: "Остановить",
    running: "Работает",
    stopped: "Остановлена",
    light: {
      off: "Нода Yggdrasil остановлена",
      alone: "Работает без пиров: сеть недоступна",
      up: "Работает, подключена к сети",
    },
    runningFor: "уже {uptime}",
    identity: "Идентификатор",
    more: "Ещё",
    newIdentity: "Новый идентификатор",
    confirmNewIdentity: "Забыть текущий идентификатор? Нода получит новый адрес.",
  },

  peers: {
    title: "Пиры",
    add: "Добавить",
    hint: "Браузер умеет открывать только <code>ws://</code> и <code>wss://</code>. Пиры с самоподписанным сертификатом доступны через локальный шлюз websocat.",
    traffic: "RX / TX",
    latency: "Задержка",
    uptime: "Аптайм",
    cost: "Стоимость",
    costValue: "стоимость {value}",
    up: "подключён",
    connecting: "подключение",
    down: "недоступен",
    error: "Ошибка",
    empty: "Пиров пока нет. Добавьте URI ws:// или wss:// выше.",
    ping: "Ping",
    remove: "Удалить",
  },

  ping: {
    title: "Ping",
    count: "Сколько проб отправить; 0 — пинговать до остановки",
    hint: "ICMPv6-запросы (echo request), которые нода отправляет сама. Первый проб к адресу, с которым нода ещё не общалась, обычно теряется, пока ищется маршрут до него.",
    start: "Ping",
    stop: "Стоп",
    probe: "seq={seq} {rtt} мс",
    timeout: "seq={seq} таймаут",
    error: "ошибка: {error}",
    failed: "не удалось: {error}",
    resolving: "ищем {name}…",
    resolved: "{name} — это {addresses}",
    rtt: "{min} / {avg} / {max} мс",
    noReplies: "нет ответов",
    summary: "отправлено {sent}, получено {received}, потерь {loss}%, {rtt} мин / ср / макс, {reason}",
    reason: { completed: "завершено", stopped: "остановлено", error: "ошибка" },
  },

  forward: {
    title: "Forward TCP Port",
    local: "Local",
    remote: "Remote",
    helper: "Helper",
    start: "Запустить",
    stop: "Остановить",
    hint: "websocat запускается на этом компьютере. Он слушает WebSocket-адрес и локальный порт и передаёт ноде локальных клиентов по одному за раз:",
    limits: "Один клиент за раз: второй, подключившийся в это время, получает отказ. Сервис, который говорит первым, а не клиент, недоступен.",
    waiting: "Ждёт клиента; обслужено: {sessions}.",
    session: "Обслуживает клиента.",
    retrying: "websocat недоступен на {url}, пробуем снова.",
  },

  start: {
    open: "Открыть",
    add: "Добавить в закладки",
    remove: "Убрать закладку",
    bookmarks: "Закладки",
    empty: "Закладок пока нет. Откройте страницу и нажмите звезду.",
    nodeStopped: "Нода Yggdrasil остановлена.",
    nodeHint: "Страницы сети открываются, только пока она работает.",
    startNode: "Запустить ноду",
  },

  browser: {
    navigation: "Страница",
    home: "Стартовая страница",
    back: "Назад",
    forward: "Вперёд",
    reload: "Перезагрузить",
    stop: "Остановить загрузку",
    more: "Ещё",
    address: "Адрес в сети",
    frame: "Страница из сети",
    stopped: "Нода Yggdrasil остановлена: запустите её, чтобы открывать страницы.",
    unsupported: "Страницы здесь показывать нельзя: {error}.",
    noproxy: "сайт прокси, который их показывает, не ответил",
    left: "Страница ушла из сети сама и не показывается.",
    alone: "Нода работает без пиров: для страниц сети нужен хотя бы один.",
    failed: "Страница не открылась: {error}",
  },

  close: "Закрыть",

  copy: { copy: "Копировать", copied: "Скопировано" },

  units: { ms: "{value} мс" },

  settings: { title: "Настройки" },

  theme: { title: "Тема", auto: "Авто", light: "Светлая", dark: "Тёмная" },

  lang: { title: "Язык" },

  log: { title: "Журнал", clear: "Очистить" },
};
