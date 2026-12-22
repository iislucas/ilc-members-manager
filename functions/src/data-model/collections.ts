/* collections.ts
 *
 * Enums representing top-level Firestore collections and subcollections.
 * Avoids raw string literals and centralizes database schema paths.
 */

export enum FirestoreCollection {
  Members = 'members',
  Schools = 'schools',
  Instructors = 'instructors',
  Products = 'products',
  ProductDrafts = 'product_drafts',
  Gradings = 'gradings',
  Orders = 'orders',
  Acl = 'acl',
  System = 'system',
  Events = 'events',
  Videos = 'videos',
  VideoGrants = 'video_grants',
  Statistics = 'statistics',
  MembersPost = 'members-post',
  ArticlesPost = 'articles-post',
  InstructorsPost = 'instructors-post',
  NewsPost = 'news-post',
  Mail = 'mail',
  DeletionLogs = 'deletion_logs',
  SupportThreads = 'support_threads',
  ClassIndex = 'class_index',
  ClassCheckIns = 'class_checkins',
  ClassGeocodeCache = 'class_geocode_cache',
  ClassBalanceGrants = 'class_balance_grants',
  ClassAttendanceSummaries = 'class_attendance_summaries',
  ClassCalendarSettings = 'class_calendar_settings',
  ClassCalendarWatches = 'class_calendar_watches',
}

export enum FirestoreSubcollection {
  Registrations = 'registrations',
  Events = 'events',
  Orders = 'orders',
  Notifications = 'notifications',
  Uploads = 'uploads',
  VideoProgress = 'videoProgress',
  VideoGrants = 'videoGrants',
  PushSubscriptions = 'pushSubscriptions',
  Gradings = 'gradings',
  Members = 'members',
  Deletions = 'deletions',
  VideoTimeRanges = 'videoTimeRanges',
  Messages = 'messages',
  InternalNotes = 'internal_notes',
  Drafts = 'drafts',
  CheckInPreferences = 'checkInPreferences',
  ChatChannels = 'chat_channels',
  ChatMemberStates = 'chat_member_states',
  Threads = 'threads',
}
