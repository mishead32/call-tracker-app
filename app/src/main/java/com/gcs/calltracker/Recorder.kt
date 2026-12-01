package com.gcs.calltracker

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.util.Base64
import org.json.JSONObject

/**
 * Call recording upload. The phone's OWN call recorder (POCO / Xiaomi, Samsung, Oppo, Vivo... "auto record calls")
 * saves each recording as a file. The manager picks that folder once; this class then uploads every NEW
 * audio file in it to the company Google Drive through the Sheet's web app. The app never records audio itself.
 */
object Recorder {
    const val MAX_BYTES = 8L * 1024 * 1024
    private val EXT = setOf("m4a", "mp3", "aac", "amr", "wav", "3gp", "3ga", "ogg", "opus", "awb")

    private class Rec(val uri: Uri, val name: String, val mtime: Long, val size: Long)

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("ct", Context.MODE_PRIVATE)

    fun folderName(ctx: Context): String = prefs(ctx).getString("recName", "") ?: ""

    /** True when a folder was chosen and Android still lets the app read it. */
    fun isOn(ctx: Context): Boolean {
        val t = prefs(ctx).getString("recTree", "") ?: ""
        if (t.isEmpty()) return false
        val u = Uri.parse(t)
        return ctx.contentResolver.persistedUriPermissions.any { it.uri == u && it.isReadPermission }
    }

    /** Called with the folder the admin picked. Only recordings made from now on are uploaded. */
    fun setFolder(ctx: Context, tree: Uri) {
        try {
            ctx.contentResolver.takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (e: Exception) { /* still try to use it */ }
        val docId = try { DocumentsContract.getTreeDocumentId(tree) } catch (e: Exception) { tree.lastPathSegment ?: "" }
        prefs(ctx).edit().putString("recTree", tree.toString()).putString("recName", docId.substringAfter(':'))
            .putLong("recLast", System.currentTimeMillis()).apply()
    }

    fun clear(ctx: Context) {
        val t = prefs(ctx).getString("recTree", "") ?: ""
        if (t.isNotEmpty()) try { ctx.contentResolver.releasePersistableUriPermission(Uri.parse(t), Intent.FLAG_GRANT_READ_URI_PERMISSION) } catch (e: Exception) {}
        prefs(ctx).edit().remove("recTree").remove("recName").apply()
    }

    private fun list(ctx: Context, tree: Uri, docId: String, depth: Int, out: MutableList<Rec>, anyType: Boolean = false) {
        val kids = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId)
        ctx.contentResolver.query(
            kids,
            arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED, DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_MIME_TYPE
            ), null, null, null
        )?.use { c ->
            while (c.moveToNext()) {
                val id = c.getString(0) ?: continue
                val name = c.getString(1) ?: continue
                val mod = c.getLong(2)
                val size = c.getLong(3)
                val mime = c.getString(4) ?: ""
                if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                    if (depth < 3) list(ctx, tree, id, depth + 1, out, anyType)
                } else if (anyType || (name.substringAfterLast('.', "").lowercase() in EXT && mod > 0)) {
                    out.add(Rec(DocumentsContract.buildDocumentUriUsingTree(tree, id), name, mod, size))
                }
            }
        }
    }

    /** Plain-words report of what the app can see in the chosen folder (for the Test folder button). */
    fun diagnose(ctx: Context): String {
        if (!isOn(ctx)) return "No folder chosen (or Android removed access). Tap Choose call-recording folder."
        val tree = Uri.parse(prefs(ctx).getString("recTree", "") ?: return "No folder chosen.")
        val all = ArrayList<Rec>()
        try { list(ctx, tree, DocumentsContract.getTreeDocumentId(tree), 0, all, true) } catch (e: Exception) { return "Cannot read this folder: ${e.message}" }
        if (all.isEmpty()) return "Folder '${folderName(ctx)}' is EMPTY. The phone is not saving recordings here. Check the phone's own call recorder: is auto-record ON, and which folder does it use?"
        val audio = all.filter { it.name.substringAfterLast('.', "").lowercase() in EXT }
        val fmt = java.text.SimpleDateFormat("dd MMM HH:mm", java.util.Locale.US)
        val newest = all.maxByOrNull { it.mtime }!!
        val last = prefs(ctx).getLong("recLast", 0L)
        val waiting = audio.count { it.mtime > last }
        val err = prefs(ctx).getString("recErr", "") ?: ""
        return (if (err.isNotEmpty()) "LAST UPLOAD ERROR: $err\n\n" else "") + "Folder '${folderName(ctx)}': ${all.size} files, ${audio.size} audio. Newest: ${newest.name} (${fmt.format(java.util.Date(newest.mtime))}). " +
            "Waiting to upload: $waiting. (Only recordings made after the folder was chosen are uploaded.)"
    }

    /** Uploads new recordings, oldest first. Returns how many were sent. Stops quietly on a network problem and retries next time. */
    fun uploadNew(ctx: Context, url: String, token: String): Int {
        if (!isOn(ctx)) return 0
        val p = prefs(ctx)
        val tree = Uri.parse(p.getString("recTree", "") ?: return 0)
        val found = ArrayList<Rec>()
        try { list(ctx, tree, DocumentsContract.getTreeDocumentId(tree), 0, found) } catch (e: Exception) { return 0 }
        val now = System.currentTimeMillis()
        var last = p.getLong("recLast", now)
        var sent = 0
        for (r in found.sortedBy { it.mtime }) {
            if (r.mtime <= last) continue
            if (now - r.mtime < 20_000) break          // phone may still be writing this file; next run picks it up
            if (r.size > MAX_BYTES || r.size <= 0) { last = r.mtime; continue }   // too big (about 25+ min) or empty: skip
            val bytes = try { ctx.contentResolver.openInputStream(r.uri)?.use { it.readBytes() } } catch (e: Exception) { null } ?: break
            val body = JSONObject().put("action", "rec").put("token", token).put("name", r.name).put("mtime", r.mtime)
                .put("data", Base64.encodeToString(bytes, Base64.NO_WRAP)).toString()
            val reply = Syncer.post(url, body)
            if (reply == null) { p.edit().putString("recErr", "no internet or Sheet not reachable").apply(); break }
            if (!reply.contains("\"ok\":true")) { p.edit().putString("recErr", "Sheet said: " + reply.take(150)).apply(); break }
            p.edit().remove("recErr").apply()
            last = r.mtime
            sent++
            p.edit().putLong("recLast", last).apply()
        }
        if (last != p.getLong("recLast", 0L)) p.edit().putLong("recLast", last).apply()
        return sent
    }
}
