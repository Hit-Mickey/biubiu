package com.hitmickey.biubiu

import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.media.MediaMetadataRetriever
import android.util.LruCache
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document as Doc
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import org.json.JSONArray
import java.io.File
import java.security.MessageDigest

/** All music operations use grants returned by the system directory picker. */
internal class MusicDocuments(private val context: Context) {
    private val resolver get() = context.contentResolver
    private val audio = setOf("mp3","flac","wav","m4a","aac","ogg","oga","opus","wma","aiff")
    private fun tree(uri: Uri, write: Boolean = false): Uri {
        require(uri.scheme == ContentResolver.SCHEME_CONTENT && DocumentsContract.isTreeUri(uri))
        return resolver.persistedUriPermissions.firstOrNull {
            it.isReadPermission && (!write || it.isWritePermission) && it.uri.authority == uri.authority &&
                DocumentsContract.getTreeDocumentId(it.uri) == DocumentsContract.getTreeDocumentId(uri)
        }?.uri ?: error("请在本地音乐中重新授权这个目录")
    }
    fun directoryNames(uris: JSONArray): Map<String, String> {
        val requested = (0 until uris.length()).mapTo(HashSet()) { uris.getString(it) }
        val names = mutableMapOf<String, String>()
        for (grant in resolver.persistedUriPermissions) {
            val root = grant.uri
            val key = root.toString()
            if (!grant.isReadPermission || key !in requested) continue
            try {
                val folder = DocumentsContract.buildDocumentUriUsingTree(root, DocumentsContract.getTreeDocumentId(root))
                val name = resolver.query(folder, arrayOf(Doc.COLUMN_DISPLAY_NAME), null, null, null)?.use {
                    if (it.moveToFirst()) it.getString(0) else null
                }
                if (!name.isNullOrBlank()) names[key] = name
            } catch (_: Exception) {
                // A single unavailable provider must not hide the remaining directory names.
            }
        }
        return names
    }
    private data class Entry(val uri: Uri, val name: String, val size: Long, val time: Long)
    private inline fun forEachEntry(root: Uri, visit: (Entry) -> Unit) {
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(root, DocumentsContract.getTreeDocumentId(root))
        resolver.query(children, arrayOf(Doc.COLUMN_DOCUMENT_ID, Doc.COLUMN_DISPLAY_NAME, Doc.COLUMN_SIZE, Doc.COLUMN_LAST_MODIFIED),
            null, null, null)?.use { c ->
            while (c.moveToNext()) visit(Entry(DocumentsContract.buildDocumentUriUsingTree(root, c.getString(0)),
                c.getString(1) ?: continue, c.getLong(2), c.getLong(3)))
        } ?: error("无法访问本地音乐目录")
    }
    private data class Tags(val title: String, val duration: Double, val artist: String = "", val album: String = "")
    private val tags = LruCache<String, Tags>(512)
    private fun readTags(entry: Entry): Tags {
        val key = "${entry.uri}:${entry.size}:${entry.time}"
        tags.get(key)?.let { return it }
        val fallback = entry.name.substringBeforeLast('.')
        val retriever = MediaMetadataRetriever()
        val value = try {
            retriever.setDataSource(context, entry.uri)
            Tags(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE)?.takeIf { it.isNotBlank() } ?: fallback,
                (retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0) / 1000.0,
                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST).orEmpty(),
                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM).orEmpty())
        } catch (_: RuntimeException) { Tags(fallback, 0.0) }
        finally { retriever.release() }
        tags.put(key,value)
        return value
    }
    fun scan(dirs: JSONArray, ids: JSONArray?): List<Map<String, Any>> {
        val wanted = ids?.let { a -> (0 until a.length()).mapTo(HashSet()) { a.getString(it) } }
        val result = mutableListOf<Map<String, Any>>()
        val md = MessageDigest.getInstance("MD5")
        val grants = resolver.persistedUriPermissions.filter { it.isReadPermission }.associateBy { it.uri.toString() }
        for (i in 0 until dirs.length()) {
            if (wanted?.isEmpty() == true) break
            val dir = dirs.getString(i)
            val root = grants[dir]?.uri
            if (root == null) {
                if (wanted == null) error("请重新授权本地音乐目录")
                continue
            }
            try {
                forEachEntry(root) { entry ->
                    val ext = entry.name.substringAfterLast('.', "").lowercase()
                    if (ext !in audio) return@forEachEntry
                    val path = entry.uri.toString()
                    val id = java.math.BigInteger(1, md.digest(path.toByteArray())).toString(16).padStart(32, '0')
                    if (wanted != null) {
                        if (!wanted.remove(id)) return@forEachEntry
                        result.add(mapOf("id" to id, "path" to path))
                        if (wanted.isEmpty()) return result
                    } else {
                        val tag = readTags(entry)
                        result.add(mapOf("id" to id, "path" to path, "dir" to dir, "title" to tag.title, "duration" to tag.duration,
                            "filename" to entry.name, "artist" to tag.artist, "album" to tag.album,
                            "format" to ext, "size" to entry.size, "createdAt" to entry.time, "modifiedAt" to entry.time))
                    }
                }
            } catch (e: Exception) {
                if (wanted == null) throw e
            }
        }
        return result
    }
    fun fd(uri: Uri): Int {
        tree(uri)
        return resolver.openFileDescriptor(uri, "r")?.use { it.detachFd() } ?: error("无法打开音频文件")
    }
    fun delete(uri: Uri, dirs: JSONArray): Boolean {
        val root = tree(uri, true)
        require((0 until dirs.length()).any { dirs.getString(it) == root.toString() })
        var audioFile = false
        forEachEntry(root) { item ->
            if (item.uri == uri) audioFile = item.name.substringAfterLast('.', "").lowercase() in audio
        }
        return audioFile && DocumentsContract.deleteDocument(resolver, uri)
    }
    fun lyrics(uri: Uri): List<String> {
        val root = tree(uri)
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(root, DocumentsContract.getTreeDocumentId(root))
        // Keep only the two matching document IDs, even for a directory with thousands of lyrics.
        return resolver.query(children, arrayOf(Doc.COLUMN_DOCUMENT_ID, Doc.COLUMN_DISPLAY_NAME),
            null, null, null)?.use { cursor ->
            val target = DocumentsContract.getDocumentId(uri)
            var stem: String? = null
            while (cursor.moveToNext()) {
                if (cursor.getString(0) == target) {
                    stem = cursor.getString(1)?.substringBeforeLast('.')
                    break
                }
            }
            if (stem == null) return emptyList()
            val spl = "$stem.spl"
            val lrc = "$stem.lrc"
            var splId: String? = null
            var lrcId: String? = null
            cursor.moveToPosition(-1)
            while (cursor.moveToNext()) {
                val name = cursor.getString(1)
                if (splId == null && spl.equals(name, true)) splId = cursor.getString(0)
                if (lrcId == null && lrc.equals(name, true)) lrcId = cursor.getString(0)
                if (splId != null && lrcId != null) break
            }
            listOfNotNull(splId, lrcId).map { DocumentsContract.buildDocumentUriUsingTree(root, it).toString() }
        }.orEmpty()
    }
    fun publish(file: File, directory: String?): String {
        require(file.canonicalFile.toPath().startsWith(File(context.filesDir, "downloads").canonicalFile.toPath())) { "无法读取应用的下载暂存文件" }
        val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension) ?: "application/octet-stream"
        val uri = if (directory?.startsWith("content://") == true) {
            val root = tree(Uri.parse(directory), true)
            val parent = DocumentsContract.buildDocumentUriUsingTree(root, DocumentsContract.getTreeDocumentId(root))
            DocumentsContract.createDocument(resolver, parent, mime, file.name)
        } else if (Build.VERSION.SDK_INT >= 29) {
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, file.name)
                put(MediaStore.MediaColumns.MIME_TYPE, mime)
                put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/BiuBiu")
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        } else return file.absolutePath
        requireNotNull(uri) { "无法创建下载文件" }
        try {
            resolver.openOutputStream(uri, "w")!!.use { out -> file.inputStream().use { it.copyTo(out) } }
            if (Build.VERSION.SDK_INT >= 29 && uri.authority == MediaStore.AUTHORITY)
                resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
        } catch (e: Exception) {
            runCatching { resolver.delete(uri, null, null) }
            throw e
        }
        return uri.toString()
    }
}
