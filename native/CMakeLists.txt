# Builds the compiled Lean model as a native shared library, plus the C ABI shim and a test.
#
# Inputs (set by CI or by hand):
#   LEAN_PREFIX   output of `lean --print-prefix` for the pinned toolchain
#   LEAN_IR_DIR   Lake's C output directory, e.g. lean/.lake/build/ir

cmake_minimum_required(VERSION 3.16)
project(gatekeeper_native C)

# Lean's generated C is only fast when optimised. Without this, a plain `cmake -B build` compiles it at -O0,
# which made each step call about 15x slower in the order-lifecycle spike.
if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release CACHE STRING "Build type" FORCE)
endif()

set(LEAN_PREFIX "" CACHE PATH "Lean toolchain prefix (lean --print-prefix)")
set(LEAN_IR_DIR "" CACHE PATH "Lake IR output directory containing Gatekeeper/**/*.c")

if(NOT LEAN_PREFIX OR NOT LEAN_IR_DIR)
  message(FATAL_ERROR "set LEAN_PREFIX and LEAN_IR_DIR")
endif()

file(GLOB_RECURSE LEAN_C_SOURCES "${LEAN_IR_DIR}/Gatekeeper/*.c")
# The library root module (Gatekeeper.c) imports every generated module and provides the initialiser.
list(APPEND LEAN_C_SOURCES "${LEAN_IR_DIR}/Gatekeeper.c")
if(NOT LEAN_C_SOURCES)
  message(FATAL_ERROR "no Lean C sources found under ${LEAN_IR_DIR}; run lake build first")
endif()

add_library(gk_order_lifecycle SHARED
  ${LEAN_C_SOURCES}
  gk_order_lifecycle_shim.c
)
target_include_directories(gk_order_lifecycle PRIVATE
  "${LEAN_PREFIX}/include"
  "${LEAN_IR_DIR}"
)
target_link_directories(gk_order_lifecycle PRIVATE "${LEAN_PREFIX}/lib/lean")
target_link_libraries(gk_order_lifecycle PRIVATE leanshared)
set_target_properties(gk_order_lifecycle PROPERTIES
  BUILD_RPATH "${LEAN_PREFIX}/lib/lean"
  INSTALL_RPATH "${LEAN_PREFIX}/lib/lean"
)

enable_testing()
add_executable(order_lifecycle_test tests/order_lifecycle_test.c)
target_include_directories(order_lifecycle_test PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}")
target_link_libraries(order_lifecycle_test PRIVATE gk_order_lifecycle)
set_target_properties(order_lifecycle_test PROPERTIES
  BUILD_RPATH "${LEAN_PREFIX}/lib/lean"
)
add_test(NAME order_lifecycle COMMAND order_lifecycle_test)
