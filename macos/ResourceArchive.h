// Narrow ABI surface for the macOS system libarchive (read-only ZIP access).
#include <stddef.h>
#include <stdint.h>
struct archive;
struct archive_entry;
struct archive *archive_read_new(void);
int archive_read_support_format_zip(struct archive *);
int archive_read_open_filename(struct archive *, const char *, size_t);
int archive_read_next_header(struct archive *, struct archive_entry **);
const char *archive_entry_pathname_utf8(struct archive_entry *);
unsigned int archive_entry_filetype(struct archive_entry *);
const char *archive_entry_hardlink(struct archive_entry *);
int64_t archive_entry_size(struct archive_entry *);
long archive_read_data(struct archive *, void *, size_t);
int archive_read_free(struct archive *);
unsigned int archive_entry_perm(struct archive_entry *);
