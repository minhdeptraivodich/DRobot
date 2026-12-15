#pragma once
#include <stddef.h>
#include <string.h>

namespace thucte {
// Whole-line enqueue, partial nonblocking socket writes, no interleaved JSON.
template <size_t Capacity>
class TcpOutbox {
  char bytes[Capacity];
  size_t head=0,tail=0,used=0;
public:
  size_t pending() const { return used; }
  const char *data() const { return bytes+head; }
  size_t contiguous() const { return used<Capacity-head ? used : Capacity-head; }
  void clear() { head=tail=used=0; }
  bool pushLine(const char *text,size_t length) {
    if (length>=Capacity || length+1>Capacity-used || (!text&&length)) return false;
    for (size_t i=0;i<length;i++) { bytes[tail]=text[i]; tail=(tail+1)%Capacity; }
    bytes[tail]='\n'; tail=(tail+1)%Capacity; used+=length+1;
    return true;
  }
  void consume(size_t length) {
    if (length>used) length=used;
    head=(head+length)%Capacity; used-=length;
    if (!used) head=tail=0;
  }
};
}
