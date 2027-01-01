package com.yms.music

import android.content.ContentUris
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Base64
import android.util.Size
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.InputStream
import java.nio.charset.StandardCharsets
import java.security.MessageDigest

/**
 * Unified, zero-copy Android artwork extractor enforcing strict priority:
 * 1. Embedded metadata artwork (ID3 APIC/PIC, FLAC PICTURE, MP4 covr, OGG/OPUS METADATA_BLOCK_PICTURE, WAV id3)
 * 2. Android MediaStore album art (Album ID / MediaStore thumbnail)
 * 3. External folder cover files (cover.* > folder.* > album.* > front.* > artwork.*)
 *
 * Strictly uses bounded stream inspection and inSampleSize downsampling without copying audio/image files.
 */
object YmsArtworkExtractor {

    private const val MAX_TAG_INSPECT_BYTES = 6 * 1024 * 1024 // 6 MB cap to prevent GC/OOM spikes
    private const val MAX_EXTERNAL_IMAGE_BYTES = 6 * 1024 * 1024 // 6 MB
    private const val MAX_FLAC_PICTURE_BYTES = 6 * 1024 * 1024 // 6 MB

    private val FOLDER_COVER_REGEX = Regex(
        "^(cover|folder|album|front|artwork)\\.(jpg|jpeg|png|webp)$",
        RegexOption.IGNORE_CASE
    )

    data class ArtworkResult(
        val jpegBytes: ByteArray,
        val coverSource: String,
        val coverHash: String
    )

    fun getFolderCoverPriority(fileName: String?): Int {
        if (fileName.isNullOrBlank()) return -1
        val match = FOLDER_COVER_REGEX.matchEntire(fileName.trim()) ?: return -1
        val stem = match.groupValues[1].lowercase()
        val ext = match.groupValues[2].lowercase()
        val stemRank = when (stem) {
            "cover" -> 0
            "folder" -> 1
            "album" -> 2
            "front" -> 3
            "artwork" -> 4
            else -> 99
        }
        val extRank = when (ext) {
            "jpg" -> 0
            "jpeg" -> 1
            "png" -> 2
            "webp" -> 3
            else -> 9
        }
        return (stemRank * 10) + extRank
    }

    fun extractCoverResult(
        ctx: Context,
        trackUriStr: String,
        coverUriStr: String? = null,
        albumId: Long = -1L,
        sourceType: String = "",
        maxDim: Int = 1024
    ): ArtworkResult? {
        val safeMaxDim = maxDim.coerceIn(64, 1440)
        val jpegQuality = if (safeMaxDim >= 768) 92 else 85
        val trackUri = if (trackUriStr.startsWith("content://", ignoreCase = true) || trackUriStr.startsWith("file://", ignoreCase = true)) {
            try { Uri.parse(trackUriStr) } catch (_: Throwable) { null }
        } else {
            null
        }

        // Priority 1: Embedded metadata from track itself
        if (trackUri != null) {
            val embeddedBytes = extractEmbeddedArtworkBytes(ctx, trackUri)
            if (embeddedBytes != null && embeddedBytes.isNotEmpty()) {
                val bmp = decodeScaledBitmap(embeddedBytes, safeMaxDim)
                if (bmp != null) {
                    val jpeg = compressScaledBitmapToJpeg(bmp, safeMaxDim, jpegQuality)
                    if (jpeg != null && jpeg.isNotEmpty()) {
                        return ArtworkResult(
                            jpegBytes = jpeg,
                            coverSource = "embedded",
                            coverHash = "emb_${sha256Hex16(embeddedBytes)}"
                        )
                    }
                }
            }
        }

        val cleanCoverUriStr = coverUriStr?.trim().orEmpty()
        val hasFolderCoverUri = cleanCoverUriStr.startsWith("content://", ignoreCase = true) || cleanCoverUriStr.startsWith("file://", ignoreCase = true)

        // Priority 2: Android MediaStore album art (never run ahead of embedded art;
        // if MediaStore only provides a low-res cached thumbnail and a folder cover exists, prefer the sharper folder cover)
        var smallMediaStoreBmp: Bitmap? = null
        val isMediaStoreContext = sourceType.equals("mediastore", ignoreCase = true) ||
            trackUriStr.startsWith("content://media/", ignoreCase = true)
        if (albumId > 0L || (isMediaStoreContext && trackUri != null)) {
            val msBmp = loadMediaStoreAlbumBitmap(ctx, trackUri, albumId, isMediaStoreContext, safeMaxDim)
            if (msBmp != null) {
                val msMax = maxOf(msBmp.width, msBmp.height)
                val lowResThreshold = minOf(400, safeMaxDim)
                if (!hasFolderCoverUri || msMax >= lowResThreshold) {
                    val jpeg = compressScaledBitmapToJpeg(msBmp, safeMaxDim, jpegQuality)
                    if (jpeg != null && jpeg.isNotEmpty()) {
                        val prefix = if (albumId > 0L) "ms_${albumId}_" else "ms_"
                        return ArtworkResult(
                            jpegBytes = jpeg,
                            coverSource = "mediastore",
                            coverHash = prefix + sha256Hex16(jpeg)
                        )
                    }
                } else {
                    smallMediaStoreBmp = msBmp
                }
            }
        }

        // Priority 3: External folder cover image (cover.*, folder.*, album.*, front.*, artwork.*)
        if (hasFolderCoverUri) {
            val coverUri = try { Uri.parse(cleanCoverUriStr) } catch (_: Throwable) { null }
            if (coverUri != null) {
                val rawImgBytes = readBoundedBytes(ctx, coverUri, MAX_EXTERNAL_IMAGE_BYTES)
                if (rawImgBytes != null && rawImgBytes.isNotEmpty()) {
                    val bmp = decodeScaledBitmap(rawImgBytes, safeMaxDim)
                    if (bmp != null) {
                        val msMax = smallMediaStoreBmp?.let { maxOf(it.width, it.height) } ?: 0
                        val fldMax = maxOf(bmp.width, bmp.height)
                        if (smallMediaStoreBmp == null || fldMax >= msMax) {
                            try { smallMediaStoreBmp?.recycle() } catch (_: Throwable) {}
                            smallMediaStoreBmp = null
                            val jpeg = compressScaledBitmapToJpeg(bmp, safeMaxDim, jpegQuality)
                            if (jpeg != null && jpeg.isNotEmpty()) {
                                return ArtworkResult(
                                    jpegBytes = jpeg,
                                    coverSource = "folder",
                                    coverHash = "fld_${sha256Hex16(rawImgBytes)}"
                                )
                            }
                        } else {
                            try { bmp.recycle() } catch (_: Throwable) {}
                        }
                    }
                }
            }
        }

        if (smallMediaStoreBmp != null) {
            val jpeg = compressScaledBitmapToJpeg(smallMediaStoreBmp, safeMaxDim, jpegQuality)
            if (jpeg != null && jpeg.isNotEmpty()) {
                val prefix = if (albumId > 0L) "ms_${albumId}_" else "ms_"
                return ArtworkResult(
                    jpegBytes = jpeg,
                    coverSource = "mediastore",
                    coverHash = prefix + sha256Hex16(jpeg)
                )
            }
        }

        return null
    }

    fun decodeArtworkBitmap(
        ctx: Context,
        uriStr: String,
        coverUriStr: String? = null,
        albumId: Long = -1L,
        sourceType: String = "",
        maxDim: Int = 384
    ): Bitmap? {
        val safeMaxDim = maxDim.coerceIn(64, 1440)
        val clean = uriStr.trim()
        if (clean.isEmpty()) return null
        val uri = try { Uri.parse(clean) } catch (_: Throwable) { return null }

        // If URI itself is an image document (e.g. cover.jpg content URI), decode directly
        val mime = try { ctx.contentResolver.getType(uri) ?: "" } catch (_: Throwable) { "" }
        if (mime.startsWith("image/", ignoreCase = true)) {
            val rawImg = readBoundedBytes(ctx, uri, MAX_EXTERNAL_IMAGE_BYTES)
            if (rawImg != null && rawImg.isNotEmpty()) {
                return decodeScaledBitmap(rawImg, safeMaxDim)?.let { ensureMaxDimBitmap(it, safeMaxDim) }
            }
        }

        // Priority 1: Embedded metadata
        val embeddedBytes = extractEmbeddedArtworkBytes(ctx, uri)
        if (embeddedBytes != null && embeddedBytes.isNotEmpty()) {
            val bmp = decodeScaledBitmap(embeddedBytes, safeMaxDim)
            if (bmp != null) return ensureMaxDimBitmap(bmp, safeMaxDim)
        }

        // Priority 2: MediaStore album art
        val isMediaStoreContext = sourceType.equals("mediastore", ignoreCase = true) ||
            clean.startsWith("content://media/", ignoreCase = true)
        if (albumId > 0L || isMediaStoreContext) {
            val msBmp = loadMediaStoreAlbumBitmap(ctx, uri, albumId, isMediaStoreContext, safeMaxDim)
            if (msBmp != null) return ensureMaxDimBitmap(msBmp, safeMaxDim)
        }

        // Priority 3: External folder cover URI
        val cleanCover = coverUriStr?.trim().orEmpty()
        if (cleanCover.isNotEmpty()) {
            val coverUri = try { Uri.parse(cleanCover) } catch (_: Throwable) { null }
            if (coverUri != null) {
                val rawImg = readBoundedBytes(ctx, coverUri, MAX_EXTERNAL_IMAGE_BYTES)
                if (rawImg != null && rawImg.isNotEmpty()) {
                    val bmp = decodeScaledBitmap(rawImg, safeMaxDim)
                    if (bmp != null) return ensureMaxDimBitmap(bmp, safeMaxDim)
                }
            }
        }

        return null
    }

    private fun extractEmbeddedArtworkBytes(ctx: Context, uri: Uri): ByteArray? {
        // 1a. Android native MediaMetadataRetriever (handles MP3, FLAC, M4A, AAC, MP4, etc.)
        val mmr = MediaMetadataRetriever()
        val nativePic = try {
            mmr.setDataSource(ctx, uri)
            mmr.embeddedPicture
        } catch (_: Throwable) {
            null
        } finally {
            try { mmr.release() } catch (_: Throwable) {}
        }
        if (nativePic != null && nativePic.isNotEmpty()) {
            return nativePic
        }

        // 1b. Bounded pure-Kotlin container fallback for OGG, OPUS, WAV (id3 chunk), or missed FLAC/MP4/ID3
        return try {
            ctx.contentResolver.openInputStream(uri)?.use { stream ->
                extractEmbeddedPictureFromStream(stream)
            }
        } catch (_: Throwable) {
            null
        }
    }

    private fun loadMediaStoreAlbumBitmap(
        ctx: Context,
        trackUri: Uri?,
        albumId: Long,
        allowTrackThumbnailFallback: Boolean,
        maxDim: Int
    ): Bitmap? {
        if (albumId > 0L) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                try {
                    val albumUri = ContentUris.withAppendedId(MediaStore.Audio.Albums.EXTERNAL_CONTENT_URI, albumId)
                    val bmp = ctx.contentResolver.loadThumbnail(albumUri, Size(maxDim, maxDim), null)
                    if (bmp != null) return bmp
                } catch (_: Throwable) {
                }
            }
            try {
                val legacyAlbumArtUri = ContentUris.withAppendedId(Uri.parse("content://media/external/audio/albumart"), albumId)
                val rawBytes = readBoundedBytes(ctx, legacyAlbumArtUri, MAX_EXTERNAL_IMAGE_BYTES)
                if (rawBytes != null && rawBytes.isNotEmpty()) {
                    val bmp = decodeScaledBitmap(rawBytes, maxDim)
                    if (bmp != null) return bmp
                }
            } catch (_: Throwable) {
            }
        }

        if (allowTrackThumbnailFallback && trackUri != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                val bmp = ctx.contentResolver.loadThumbnail(trackUri, Size(maxDim, maxDim), null)
                if (bmp != null) return bmp
            } catch (_: Throwable) {
            }
        }
        return null
    }

    // -------------------------------------------------------------------------
    // Bounded Binary Container Tag Parsers (ID3, FLAC, MP4, RIFF WAV, OGG/OPUS)
    // -------------------------------------------------------------------------

    private fun extractEmbeddedPictureFromStream(input: InputStream): ByteArray? {
        val header = ByteArray(16)
        val headRead = readAtMost(input, header, 16)
        if (headRead < 12) return null

        // ID3v2 at start (MP3, AAC-ADTS, etc.)
        if (header[0] == 0x49.toByte() && header[1] == 0x44.toByte() && header[2] == 0x33.toByte()) {
            return parseId3v2Picture(header, headRead, input)
        }

        // FLAC ("fLaC")
        if (header[0] == 0x66.toByte() && header[1] == 0x4C.toByte() && header[2] == 0x61.toByte() && header[3] == 0x43.toByte()) {
            return parseFlacPicture(header, headRead, input)
        }

        // RIFF WAVE ("RIFF" ... "WAVE")
        if (header[0] == 0x52.toByte() && header[1] == 0x49.toByte() && header[2] == 0x46.toByte() && header[3] == 0x46.toByte() &&
            header[8] == 0x57.toByte() && header[9] == 0x41.toByte() && header[10] == 0x56.toByte() && header[11] == 0x45.toByte()
        ) {
            return parseWavId3Picture(header, headRead, input)
        }

        // OGG / OPUS ("OggS")
        if (header[0] == 0x4F.toByte() && header[1] == 0x67.toByte() && header[2] == 0x67.toByte() && header[3] == 0x53.toByte()) {
            return parseOggVorbisPicture(header, headRead, input)
        }

        // MP4 / M4A / QuickTime ("ftyp" / "moov" / "free" / "wide" / "mdat")
        val boxType = String(header, 4, 4, StandardCharsets.US_ASCII)
        if (boxType == "ftyp" || boxType == "moov" || boxType == "free" || boxType == "wide" || boxType == "mdat") {
            return parseMp4CovrPicture(header, headRead, input)
        }

        return null
    }

    private fun parseId3v2Picture(first16: ByteArray, firstLen: Int, input: InputStream): ByteArray? {
        if (firstLen < 10) return null
        val verMajor = first16[3].toInt() and 0xFF
        val flags = first16[5].toInt() and 0xFF
        val tagSize = readSynchsafe(first16, 6)
        if (tagSize <= 0 || tagSize > MAX_TAG_INSPECT_BYTES) return null

        val body = ByteArray(tagSize)
        val already = (firstLen - 10).coerceAtLeast(0).coerceAtMost(tagSize)
        if (already > 0) System.arraycopy(first16, 10, body, 0, already)
        val restRead = if (tagSize > already) readAtMost(input, body, tagSize - already, already) else 0
        val total = already + restRead
        if (total <= 6) return null

        return extractApicFromId3TagBody(body, total, verMajor, flags)
    }

    private fun extractApicFromId3TagBody(rawBody: ByteArray, rawLen: Int, verMajor: Int, tagFlags: Int): ByteArray? {
        val body = if ((tagFlags and 0x80) != 0 && verMajor <= 3) unsynchronize(rawBody, rawLen) else rawBody
        val limit = if ((tagFlags and 0x80) != 0 && verMajor <= 3) body.size else rawLen

        var pos = 0
        if ((tagFlags and 0x40) != 0 && pos + 4 <= limit) {
            val extSize = if (verMajor == 4) readSynchsafe(body, pos) else readUint32BE(body, pos).toInt()
            if (extSize > 0) pos += extSize
        }

        val isV22 = (verMajor == 2)
        val hdrLen = if (isV22) 6 else 10
        var fallbackPic: ByteArray? = null

        while (pos + hdrLen <= limit) {
            if (body[pos] == 0.toByte()) break
            val frameId: String
            var frameSize: Int
            var frameFlags = 0
            if (isV22) {
                frameId = String(body, pos, 3, StandardCharsets.US_ASCII)
                frameSize = ((body[pos + 3].toInt() and 0xFF) shl 16) or
                    ((body[pos + 4].toInt() and 0xFF) shl 8) or
                    (body[pos + 5].toInt() and 0xFF)
            } else {
                frameId = String(body, pos, 4, StandardCharsets.US_ASCII)
                frameSize = if (verMajor == 4) readSynchsafe(body, pos + 4) else readUint32BE(body, pos + 4).toInt()
                frameFlags = ((body[pos + 8].toInt() and 0xFF) shl 8) or (body[pos + 9].toInt() and 0xFF)
            }
            pos += hdrLen
            if (frameSize <= 0 || pos + frameSize > limit) break

            if ((frameId == "APIC" || frameId == "PIC") && frameSize > 6) {
                var fData = body.copyOfRange(pos, pos + frameSize)
                if (verMajor == 4 && (frameFlags and 0x0002) != 0) {
                    fData = unsynchronize(fData, fData.size)
                }
                val parsed = decodeId3ApicPayloadWithType(fData, isV22)
                if (parsed != null && parsed.second.isNotEmpty()) {
                    if (parsed.first == 3) return parsed.second
                    if (fallbackPic == null || parsed.second.size > fallbackPic.size) {
                        fallbackPic = parsed.second
                    }
                }
            }
            pos += frameSize
        }
        return fallbackPic
    }

    private fun decodeId3ApicPayloadWithType(fData: ByteArray, isV22: Boolean): Pair<Int, ByteArray>? {
        if (fData.size <= 6) return null
        val enc = fData[0].toInt() and 0xFF
        var p = 1
        if (isV22) {
            p = 4 // 3-byte image format ("JPG"/"PNG")
        } else {
            while (p < fData.size && fData[p] != 0.toByte()) p++
            p += 1
        }
        if (p >= fData.size) return null
        val picType = fData[p].toInt() and 0xFF
        p += 1 // picture type byte
        if (enc == 1 || enc == 2) {
            while (p + 1 < fData.size && !(fData[p] == 0.toByte() && fData[p + 1] == 0.toByte())) {
                p += 2
            }
            p += 2
        } else {
            while (p < fData.size && fData[p] != 0.toByte()) {
                p++
            }
            p += 1
        }
        if (p >= fData.size) return null
        return picType to fData.copyOfRange(p, fData.size)
    }

    private fun parseFlacPicture(first16: ByteArray, firstLen: Int, input: InputStream): ByteArray? {
        // Reassemble a cursor starting at byte 4 after "fLaC"
        val combined = prependLeftover(first16, 4, firstLen, input)
        var fallbackPic: ByteArray? = null
        var vorbisFallback: ByteArray? = null
        val hdr = ByteArray(4)
        while (readExact(combined, hdr, 4)) {
            val b0 = hdr[0].toInt() and 0xFF
            val isLast = (b0 and 0x80) != 0
            val blockType = b0 and 0x7F
            val len = ((hdr[1].toInt() and 0xFF) shl 16) or
                ((hdr[2].toInt() and 0xFF) shl 8) or
                (hdr[3].toInt() and 0xFF)
            if (len < 0) break

            if (blockType == 6 && len in 20..MAX_FLAC_PICTURE_BYTES) {
                val picBlock = ByteArray(len)
                if (readExact(combined, picBlock, len)) {
                    val parsed = parseFlacPictureStructureWithType(picBlock)
                    if (parsed != null && parsed.second.isNotEmpty()) {
                        if (parsed.first == 3) return parsed.second
                        if (fallbackPic == null || parsed.second.size > fallbackPic.size) {
                            fallbackPic = parsed.second
                        }
                    }
                }
            } else if (blockType == 4 && vorbisFallback == null && len in 12..MAX_TAG_INSPECT_BYTES) {
                val vcBlock = ByteArray(len)
                if (readExact(combined, vcBlock, len)) {
                    vorbisFallback = parseVorbisCommentPicture(vcBlock)
                }
            } else {
                if (!skipExactly(combined, len.toLong())) break
            }

            if (isLast) break
        }
        return fallbackPic ?: vorbisFallback
    }

    private fun parseFlacPictureStructure(block: ByteArray): ByteArray? {
        return parseFlacPictureStructureWithType(block)?.second
    }

    private fun parseFlacPictureStructureWithType(block: ByteArray): Pair<Int, ByteArray>? {
        if (block.size < 32) return null
        val picType = readUint32BE(block, 0).toInt()
        var p = 4 // picture type
        val mimeLen = readUint32BE(block, p).toInt()
        p += 4
        if (mimeLen < 0 || p + mimeLen + 4 > block.size) return null
        p += mimeLen
        val descLen = readUint32BE(block, p).toInt()
        p += 4
        if (descLen < 0 || p + descLen + 20 > block.size) return null
        p += descLen + 16 // width, height, depth, indexed colors
        val dataLen = readUint32BE(block, p).toInt()
        p += 4
        if (dataLen <= 0 || p + dataLen > block.size) return null
        return picType to block.copyOfRange(p, p + dataLen)
    }

    private fun parseWavId3Picture(first16: ByteArray, firstLen: Int, input: InputStream): ByteArray? {
        val stream = prependLeftover(first16, 12, firstLen, input)
        val chunkHdr = ByteArray(8)
        while (readExact(stream, chunkHdr, 8)) {
            val id = String(chunkHdr, 0, 4, StandardCharsets.US_ASCII)
            val size = readUint32LE(chunkHdr, 4)
            if (size < 0 || size > 1_000_000_000L) break
            val paddedSize = size + (size and 1L)
            if ((id.equals("id3 ", ignoreCase = true) || id.equals("ID32", ignoreCase = true)) && size in 10L..MAX_TAG_INSPECT_BYTES.toLong()) {
                val tagBytes = ByteArray(size.toInt())
                if (readExact(stream, tagBytes, tagBytes.size)) {
                    if (tagBytes.size >= 10 && tagBytes[0] == 0x49.toByte() && tagBytes[1] == 0x44.toByte() && tagBytes[2] == 0x33.toByte()) {
                        val verMajor = tagBytes[3].toInt() and 0xFF
                        val flags = tagBytes[5].toInt() and 0xFF
                        val id3Size = readSynchsafe(tagBytes, 6).coerceAtMost(tagBytes.size - 10)
                        if (id3Size > 6) {
                            val pic = extractApicFromId3TagBody(tagBytes.copyOfRange(10, 10 + id3Size), id3Size, verMajor, flags)
                            if (pic != null && pic.isNotEmpty()) return pic
                        }
                    }
                }
                if (paddedSize > size && !skipExactly(stream, paddedSize - size)) break
            } else {
                if (!skipExactly(stream, paddedSize)) break
            }
        }
        return null
    }

    private fun parseOggVorbisPicture(first16: ByteArray, firstLen: Int, input: InputStream): ByteArray? {
        // Read initial bounded buffer (up to MAX_TAG_INSPECT_BYTES) and assemble Vorbis/Opus comment packet
        val stream = prependLeftover(first16, 0, firstLen, input)
        val buf = readUpTo(stream, MAX_TAG_INSPECT_BYTES) ?: return null
        if (buf.size < 32) return null

        // Walk OggS pages cleanly so multi-page large METADATA_BLOCK_PICTURE comments reassemble!
        var p = 0
        var packetOut = ByteArrayOutputStream()
        var packetIndex = 0
        while (p + 27 <= buf.size) {
            if (buf[p] != 0x4F.toByte() || buf[p + 1] != 0x67.toByte() || buf[p + 2] != 0x67.toByte() || buf[p + 3] != 0x53.toByte()) {
                break
            }
            val numSegments = buf[p + 26].toInt() and 0xFF
            val segTableStart = p + 27
            val dataStart = segTableStart + numSegments
            if (dataStart > buf.size) break

            var pagePayloadLen = 0
            for (i in 0 until numSegments) {
                pagePayloadLen += (buf[segTableStart + i].toInt() and 0xFF)
            }
            if (dataStart + pagePayloadLen > buf.size) {
                // Partial last page within bounded read — append what we have and test
                val partialLen = (buf.size - dataStart).coerceAtLeast(0)
                if (packetIndex == 1 && partialLen > 0) {
                    packetOut.write(buf, dataStart, partialLen)
                    val maybe = inspectOggCommentPacket(packetOut.toByteArray())
                    if (maybe != null) return maybe
                }
                break
            }

            var segOffset = dataStart
            for (i in 0 until numSegments) {
                val segLen = buf[segTableStart + i].toInt() and 0xFF
                if (segLen > 0) {
                    packetOut.write(buf, segOffset, segLen)
                    segOffset += segLen
                }
                if (segLen < 255) {
                    val completePacket = packetOut.toByteArray()
                    packetOut = ByteArrayOutputStream()
                    if (packetIndex >= 1) {
                        val pic = inspectOggCommentPacket(completePacket)
                        if (pic != null && pic.isNotEmpty()) return pic
                        if (packetIndex >= 2) return null
                    }
                    packetIndex++
                }
            }
            p = dataStart + pagePayloadLen
            if (packetIndex >= 3) break
        }
        return null
    }

    private fun inspectOggCommentPacket(packet: ByteArray): ByteArray? {
        if (packet.size < 16) return null
        val offset = when {
            packet.size > 7 &&
                packet[0] == 0x03.toByte() && packet[1] == 0x76.toByte() && packet[2] == 0x6F.toByte() &&
                packet[3] == 0x72.toByte() && packet[4] == 0x62.toByte() && packet[5] == 0x69.toByte() && packet[6] == 0x73.toByte() -> 7
            packet.size > 8 &&
                packet[0] == 0x4F.toByte() && packet[1] == 0x70.toByte() && packet[2] == 0x75.toByte() &&
                packet[3] == 0x73.toByte() && packet[4] == 0x54.toByte() && packet[5] == 0x61.toByte() &&
                packet[6] == 0x67.toByte() && packet[7] == 0x73.toByte() -> 8
            else -> -1
        }
        if (offset < 0) return null
        return parseVorbisCommentPicture(packet.copyOfRange(offset, packet.size))
    }

    private fun parseVorbisCommentPicture(vcBytes: ByteArray): ByteArray? {
        if (vcBytes.size < 8) return null
        var p = 0
        val vendorLen = readUint32LE(vcBytes, p)
        if (vendorLen < 0 || vendorLen > vcBytes.size) return null
        p += 4 + vendorLen.toInt()
        if (p + 4 > vcBytes.size) return null
        val commentCount = readUint32LE(vcBytes, p)
        p += 4
        if (commentCount <= 0 || commentCount > 2048) return null

        for (i in 0 until commentCount.toInt()) {
            if (p + 4 > vcBytes.size) break
            val entryLen = readUint32LE(vcBytes, p)
            p += 4
            if (entryLen <= 0 || p + entryLen > vcBytes.size) break
            val lenInt = entryLen.toInt()
            val entryStr = String(vcBytes, p, lenInt, StandardCharsets.UTF_8)
            p += lenInt
            val eqIdx = entryStr.indexOf('=')
            if (eqIdx > 0) {
                val key = entryStr.substring(0, eqIdx).trim()
                if (key.equals("METADATA_BLOCK_PICTURE", ignoreCase = true)) {
                    val b64 = entryStr.substring(eqIdx + 1).trim()
                    if (b64.isNotEmpty()) {
                        val decoded = try { Base64.decode(b64, Base64.DEFAULT) } catch (_: Throwable) { null }
                        if (decoded != null) {
                            val pic = parseFlacPictureStructure(decoded)
                            if (pic != null && pic.isNotEmpty()) return pic
                        }
                    }
                }
            }
        }
        return null
    }

    private fun parseMp4CovrPicture(first16: ByteArray, firstLen: Int, input: InputStream): ByteArray? {
        val stream = prependLeftover(first16, 0, firstLen, input)
        val hdr = ByteArray(8)
        while (readExact(stream, hdr, 8)) {
            var boxSize = readUint32BE(hdr, 0)
            val boxType = String(hdr, 4, 4, StandardCharsets.US_ASCII)
            var headerSize = 8L
            if (boxSize == 1L) {
                val ext = ByteArray(8)
                if (!readExact(stream, ext, 8)) break
                boxSize = readUint64BE(ext, 0)
                headerSize = 16L
            } else if (boxSize == 0L) {
                break
            }
            if (boxSize < headerSize) break
            val payloadSize = boxSize - headerSize
            if (boxType == "moov" && payloadSize in 8L..MAX_TAG_INSPECT_BYTES.toLong()) {
                val moovBytes = ByteArray(payloadSize.toInt())
                if (readExact(stream, moovBytes, moovBytes.size)) {
                    return walkMp4AtomsForCovr(moovBytes, 0, moovBytes.size)
                }
                return null
            } else {
                if (!skipExactly(stream, payloadSize)) break
            }
        }
        return null
    }

    private fun walkMp4AtomsForCovr(bytes: ByteArray, start: Int, end: Int): ByteArray? {
        var p = start
        while (p + 8 <= end) {
            val sz = readUint32BE(bytes, p).toInt()
            if (sz < 8 || p + sz > end) break
            val atom = String(bytes, p + 4, 4, StandardCharsets.US_ASCII)
            when (atom) {
                "trak", "mdia", "udta", "ilst" -> {
                    val found = walkMp4AtomsForCovr(bytes, p + 8, p + sz)
                    if (found != null) return found
                }
                "meta" -> {
                    if (sz > 12) {
                        // Standard MP4 meta atom has 4-byte version+flags; some encoders omit them
                        val childWithFullBox = walkMp4AtomsForCovr(bytes, p + 12, p + sz)
                        if (childWithFullBox != null) return childWithFullBox
                        val childPlain = walkMp4AtomsForCovr(bytes, p + 8, p + sz)
                        if (childPlain != null) return childPlain
                    }
                }
                "covr" -> {
                    var dp = p + 8
                    while (dp + 16 <= p + sz) {
                        val dsz = readUint32BE(bytes, dp).toInt()
                        if (dsz < 16 || dp + dsz > p + sz) break
                        val dType = String(bytes, dp + 4, 4, StandardCharsets.US_ASCII)
                        if (dType == "data") {
                            val payload = bytes.copyOfRange(dp + 16, dp + dsz)
                            if (payload.isNotEmpty()) return payload
                        }
                        dp += dsz
                    }
                }
            }
            p += sz
        }
        return null
    }

    // -------------------------------------------------------------------------
    // Stream / Bitmap / Digest Helpers
    // -------------------------------------------------------------------------

    private fun readBoundedBytes(ctx: Context, uri: Uri, maxBytes: Int): ByteArray? {
        return try {
            ctx.contentResolver.openInputStream(uri)?.use { input ->
                readUpTo(input, maxBytes)
            }
        } catch (_: Throwable) {
            null
        }
    }

    private fun decodeScaledBitmap(rawBytes: ByteArray, maxDim: Int): Bitmap? {
        if (rawBytes.isEmpty()) return null
        return try {
            val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, boundsOpts)
            if (boundsOpts.outWidth <= 0 || boundsOpts.outHeight <= 0) return null

            var sampleSize = 1
            var w = boundsOpts.outWidth
            var h = boundsOpts.outHeight
            while (w / 2 >= maxDim && h / 2 >= maxDim) {
                sampleSize *= 2
                w /= 2
                h /= 2
            }
            val decodeOpts = BitmapFactory.Options().apply {
                inSampleSize = sampleSize
                // Use RGB_565 (half memory vs ARGB_8888) for JPEG/opaque artwork output.
                inPreferredConfig = Bitmap.Config.RGB_565
            }
            try {
                BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, decodeOpts)
            } catch (_: OutOfMemoryError) {
                decodeOpts.inSampleSize = (sampleSize * 2).coerceAtLeast(2)
                try {
                    BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, decodeOpts)
                } catch (_: OutOfMemoryError) {
                    null
                }
            }
        } catch (_: Throwable) {
            null
        }
    }

    private fun ensureMaxDimBitmap(bmp: Bitmap, maxDim: Int): Bitmap {
        if (bmp.width <= maxDim && bmp.height <= maxDim) return bmp
        val scale = minOf(maxDim.toFloat() / bmp.width.toFloat(), maxDim.toFloat() / bmp.height.toFloat())
        val targetW = (bmp.width * scale).toInt().coerceAtLeast(1)
        val targetH = (bmp.height * scale).toInt().coerceAtLeast(1)
        val scaled = Bitmap.createScaledBitmap(bmp, targetW, targetH, true)
        if (scaled !== bmp) bmp.recycle()
        return scaled
    }

    private fun compressScaledBitmapToJpeg(bmp: Bitmap, maxDim: Int, quality: Int): ByteArray? {
        var current = bmp
        return try {
            current = ensureMaxDimBitmap(bmp, maxDim)
            val out = ByteArrayOutputStream()
            val ok = current.compress(Bitmap.CompressFormat.JPEG, quality, out)
            if (ok) out.toByteArray() else null
        } catch (_: Throwable) {
            null
        } finally {
            try {
                if (!current.isRecycled) current.recycle()
            } catch (_: Throwable) {
            }
        }
    }

    private fun sha256Hex16(bytes: ByteArray): String {
        return try {
            val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
            val sb = StringBuilder(16)
            for (i in 0 until minOf(8, digest.size)) {
                val b = digest[i].toInt() and 0xFF
                sb.append(Character.forDigit(b ushr 4, 16))
                sb.append(Character.forDigit(b and 0x0F, 16))
            }
            sb.toString()
        } catch (_: Throwable) {
            bytes.size.toString(36)
        }
    }

    private fun prependLeftover(buf: ByteArray, start: Int, len: Int, rest: InputStream): InputStream {
        val remain = (len - start).coerceAtLeast(0)
        if (remain == 0) return rest
        val headBytes = buf.copyOfRange(start, len)
        return object : InputStream() {
            private var pos = 0
            override fun read(): Int {
                if (pos < headBytes.size) return headBytes[pos++].toInt() and 0xFF
                return rest.read()
            }
            override fun read(b: ByteArray, off: Int, readLen: Int): Int {
                if (pos < headBytes.size) {
                    val copy = minOf(readLen, headBytes.size - pos)
                    System.arraycopy(headBytes, pos, b, off, copy)
                    pos += copy
                    return copy
                }
                return rest.read(b, off, readLen)
            }
        }
    }

    private fun readAtMost(input: InputStream, dest: ByteArray, len: Int, destOff: Int = 0): Int {
        var total = 0
        while (total < len) {
            val r = input.read(dest, destOff + total, len - total)
            if (r <= 0) break
            total += r
        }
        return total
    }

    private fun readExact(input: InputStream, dest: ByteArray, len: Int): Boolean {
        return readAtMost(input, dest, len, 0) == len
    }

    private fun readUpTo(input: InputStream, maxBytes: Int): ByteArray? {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16384)
        var total = 0
        while (total < maxBytes) {
            val read = input.read(buf, 0, minOf(buf.size, maxBytes - total))
            if (read <= 0) break
            out.write(buf, 0, read)
            total += read
        }
        return out.toByteArray()
    }

    private fun skipExactly(input: InputStream, count: Long): Boolean {
        var rem = count
        val scratch = ByteArray(8192)
        while (rem > 0L) {
            val skipped = try { input.skip(rem) } catch (_: EOFException) { 0L }
            if (skipped > 0L) {
                rem -= skipped
            } else {
                val read = input.read(scratch, 0, minOf(scratch.size.toLong(), rem).toInt())
                if (read <= 0) return false
                rem -= read
            }
        }
        return true
    }

    private fun readSynchsafe(b: ByteArray, off: Int): Int {
        return ((b[off].toInt() and 0x7F) shl 21) or
            ((b[off + 1].toInt() and 0x7F) shl 14) or
            ((b[off + 2].toInt() and 0x7F) shl 7) or
            (b[off + 3].toInt() and 0x7F)
    }

    private fun readUint32BE(b: ByteArray, off: Int): Long {
        return ((b[off].toLong() and 0xFFL) shl 24) or
            ((b[off + 1].toLong() and 0xFFL) shl 16) or
            ((b[off + 2].toLong() and 0xFFL) shl 8) or
            (b[off + 3].toLong() and 0xFFL)
    }

    private fun readUint32LE(b: ByteArray, off: Int): Long {
        return (b[off].toLong() and 0xFFL) or
            ((b[off + 1].toLong() and 0xFFL) shl 8) or
            ((b[off + 2].toLong() and 0xFFL) shl 16) or
            ((b[off + 3].toLong() and 0xFFL) shl 24)
    }

    private fun readUint64BE(b: ByteArray, off: Int): Long {
        val hi = readUint32BE(b, off)
        val lo = readUint32BE(b, off + 4)
        return (hi shl 32) or lo
    }

    private fun unsynchronize(src: ByteArray, len: Int): ByteArray {
        val out = ByteArrayOutputStream(len)
        var i = 0
        while (i < len) {
            val cur = src[i]
            out.write(cur.toInt())
            if (cur == 0xFF.toByte() && i + 1 < len && src[i + 1] == 0x00.toByte()) {
                i += 2
            } else {
                i += 1
            }
        }
        return out.toByteArray()
    }
}
