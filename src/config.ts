/**
 * Публичный адрес сайта. Используется для QR-кода и абсолютных ссылок,
 * чтобы не дублировать строку по коду.
 */
export const SITE_URL = 'https://alekcangp.github.io/kgsport/';

/**
 * Ссылка на Android-приложение, на которую ведёт QR-код «APK».
 * Файл лежит в GitHub Releases: в APK встроен maplibre 6 — он работает
 * заметно плавнее на ТВ, поэтому ml5 больше не собирается и не публикуется.
 */
export const ANDROID_URL = 'https://github.com/alekcangp/kgapk/releases/latest/download/app-release.apk';

/**
 * Версия APK-релиза, которую видно в попапе «Приложение для Android».
 * Берём из последнего релиза GitHub, чтобы не вписывать её в код вручную.
 */
export const ANDROID_RELEASES_API = 'https://api.github.com/repos/alekcangp/kgapk/releases/latest';

/** Координаты «Крутой горки» (Омск) — используются для запроса текущей температуры. */
export const LOCATION = { latitude: 55.35, longitude: 73.22 };
