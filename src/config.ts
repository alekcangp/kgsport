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
 * Обновляется вручную при выпуске новой сборки.
 */
export const ANDROID_VERSION = 'v2.2.0';

/** Координаты «Крутой горки» (Омск) — используются для запроса текущей температуры. */
export const LOCATION = { latitude: 55.35, longitude: 73.22 };
