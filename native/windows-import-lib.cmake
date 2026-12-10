# Writes a .def file listing the exports of a DLL, for `lib /def:` to turn into an MSVC import library.
#
# Usage: cmake -DDUMPBIN=<dumpbin.exe> -DDLL=<file.dll> -DDEF=<out.def> -P windows-import-lib.cmake
#
# The Lean toolchain ships libleanshared as a MinGW import library, which MSVC's linker does not read. The DLL
# itself is ordinary Windows x64 and links fine; only the import library has to be regenerated for MSVC.

execute_process(
  COMMAND "${DUMPBIN}" /nologo /exports "${DLL}"
  OUTPUT_VARIABLE dump
  RESULT_VARIABLE status
)
if(NOT status EQUAL 0)
  message(FATAL_ERROR "dumpbin /exports failed for ${DLL} (status ${status})")
endif()

string(REPLACE "\r" "" dump "${dump}")
# Each export row is: ordinal, hint, RVA, name. Rows are read line by line so that consecutive rows are all kept.
# Forwarded exports ("name = other.name") do not match and are skipped.
string(REPLACE "\n" ";" lines "${dump}")
get_filename_component(dll_name "${DLL}" NAME)
set(def "LIBRARY ${dll_name}\nEXPORTS\n")
set(count 0)
foreach(line IN LISTS lines)
  if(line MATCHES "^ +[0-9]+ +[0-9A-F]+ +[0-9A-F]+ +([A-Za-z_][A-Za-z0-9_]*)$")
    string(APPEND def "  ${CMAKE_MATCH_1}\n")
    math(EXPR count "${count} + 1")
  endif()
endforeach()
if(count EQUAL 0)
  message(FATAL_ERROR "no exports found in ${DLL}")
endif()
file(WRITE "${DEF}" "${def}")
