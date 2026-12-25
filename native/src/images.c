#include <stdio.h>
#include <string.h>
#include <libavfilter/buffersink.h>
#include <libavfilter/buffersrc.h>
#include "crop.h"
#include "decode.h"

/** Encodes one filtered picture as a JPEG (`quality` is the MJPEG qscale) or PNG. */
static AVPacket *encode_picture(Request *request, AVFrame *picture, enum AVCodecID id, int qscale) {
   const AVCodec *codec = avcodec_find_encoder(id);
   AVCodecContext *encoder = codec ? avcodec_alloc_context3(codec) : NULL;
   if (!encoder) {
      send_error(request, "This image format is not available.");
      return NULL;
   }
   encoder->width = picture->width;
   encoder->height = picture->height;
   encoder->pix_fmt = (enum AVPixelFormat)picture->format;
   encoder->time_base = (AVRational){1, 25};
   encoder->sample_aspect_ratio = (AVRational){1, 1};
   encoder->color_range = picture->color_range;
   if (id == AV_CODEC_ID_MJPEG) {
      encoder->flags |= AV_CODEC_FLAG_QSCALE;
      encoder->global_quality = qscale * FF_QP2LAMBDA;
      encoder->strict_std_compliance = FF_COMPLIANCE_UNOFFICIAL;
   } else encoder->compression_level = 6;
   AVPacket *packet = av_packet_alloc();
   int code = avcodec_open2(encoder, codec, NULL);
   if (code >= 0) {
      picture->quality = encoder->global_quality;
      picture->pict_type = AV_PICTURE_TYPE_NONE;
      code = avcodec_send_frame(encoder, picture);
   }
   if (code >= 0) code = avcodec_send_frame(encoder, NULL);
   if (code >= 0) code = avcodec_receive_packet(encoder, packet);
   avcodec_free_context(&encoder);
   if (code < 0) {
      av_packet_free(&packet);
      send_av_error(request, code, "Could not encode the picture");
      return NULL;
   }
   return packet;
}

/** Decodes the frame at `pts`, cuts it to the request's crop, shows it upright, and runs `chain` over it. */
static AVFrame *filtered_picture(Request *request, FrameReader *reader, int64_t pts, const char *chain) {
   AVFrame *frame = reader_frame_at(reader, pts);
   if (!frame) {
      if (request_cancelled(request)) send_error(request, "Cancelled");
      else send_error(request, "No frame is available at this time.");
      return NULL;
   }
   char rotate[64], cut[96] = "", full[1024];
   rotation_filters(reader->stream, rotate, sizeof rotate);
   Crop crop;
   if (crop_read(json_get(request->args, "crop"), &crop))
      snprintf(cut, sizeof cut, "crop=%d:%d:%d:%d:exact=1,", crop.width, crop.height, crop.x, crop.y);
   snprintf(full, sizeof full, "%s%s%s", cut, rotate, chain);
   VideoGraph graph;
   AVFrame *picture = NULL;
   if (video_graph_open(&graph, request, reader->stream, reader->decoder, full)) {
      picture = av_frame_alloc();
      if (av_buffersrc_add_frame(graph.source, frame) < 0 || av_buffersrc_add_frame(graph.source, NULL) < 0 ||
          av_buffersink_get_frame(graph.sink, picture) < 0) {
         av_frame_free(&picture);
         send_error(request, "Could not prepare the picture.");
      }
      video_graph_close(&graph);
   }
   av_frame_free(&frame);
   return picture;
}

/** A small JPEG of the picture near a time, at display proportions, for lists and posters. */
void op_thumbnail(Request *request) {
   const char *path = json_string(request->args, "path");
   if (!path) return send_error(request, "Missing path");
   int width = (int)json_int(request->args, "width", 320);
   FrameReader reader;
   if (!reader_open(&reader, request, path, -1, FFMAX(2, processors() / 2))) return;
   double seconds = json_number(request->args, "seconds", 0);
   int64_t start = known_time(reader.format->start_time);
   int64_t pts = av_rescale_q(start + (int64_t)(seconds * AV_TIME_BASE), AV_TIME_BASE_Q, reader.stream->time_base);
   char tonemap[512], chain[1024];
   tonemap_filters(reader.stream->codecpar, "yuv420p", tonemap, sizeof tonemap);
   /* Full-range JPEG from limited-range video keeps the player's black level. */
   snprintf(chain, sizeof chain, "scale='min(%d,iw*sar)':'trunc(ow/dar/2)*2',setsar=1,%sformat=yuvj420p", width, tonemap);
   AVFrame *picture = filtered_picture(request, &reader, pts, chain);
   reader_close(&reader);
   if (!picture) return;
   AVPacket *packet = encode_picture(request, picture, AV_CODEC_ID_MJPEG, 4);
   if (packet) {
      Str json;
      str_init(&json);
      js_begin_object(&json);
      js_key(&json, "width");
      js_int(&json, picture->width);
      js_key(&json, "height");
      js_int(&json, picture->height);
      js_end_object(&json);
      send_chunk(request, &json, packet->data, (size_t)packet->size);
      send_result(request, &json);
      str_free(&json);
      av_packet_free(&packet);
   }
   av_frame_free(&picture);
}

/** The exact source frame at `pts`, full size, written to `output` as PNG or JPEG. */
void op_still(Request *request) {
   const char *path = json_string(request->args, "path");
   const char *output = json_string(request->args, "output");
   const char *kind = json_string(request->args, "format");
   if (!path || !output || !kind) return send_error(request, "Missing path, output or format");
   bool jpeg = !strcmp(kind, "jpg");
   int quality = (int)json_int(request->args, "quality", 95);
   FrameReader reader;
   if (!reader_open(&reader, request, path, -1, 0)) return;
   int64_t pts = json_int(request->args, "pts", 0);
   char tonemap[512], chain[1024];
   tonemap_filters(reader.stream->codecpar, jpeg ? "yuv420p" : "rgb24", tonemap, sizeof tonemap);
   snprintf(chain, sizeof chain, "%sformat=%s", tonemap, jpeg ? "yuvj420p" : "rgb24");
   AVFrame *picture = filtered_picture(request, &reader, pts, chain);
   reader_close(&reader);
   if (!picture) return;
   AVPacket *packet = encode_picture(request, picture, jpeg ? AV_CODEC_ID_MJPEG : AV_CODEC_ID_PNG, 2 + ((100 - quality) * 29) / 99);
   av_frame_free(&picture);
   if (!packet) return;
   FILE *file = open_file(output, "wb");
   bool written = file && fwrite(packet->data, 1, (size_t)packet->size, file) == (size_t)packet->size;
   if (file && fclose(file)) written = false;
   av_packet_free(&packet);
   if (!written) return send_error(request, "Could not write the image.");
   Str json;
   str_init(&json);
   js_begin_object(&json);
   js_key(&json, "path");
   js_string(&json, output);
   js_end_object(&json);
   send_result(request, &json);
   str_free(&json);
}
