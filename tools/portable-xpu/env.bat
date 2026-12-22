rem Settings shared by 2_start.bat and 3_check.bat. Everything stays inside this folder.
set "HF_HUB_OFFLINE=1"
set "TRANSFORMERS_OFFLINE=1"
set "HF_HOME=%~dp0..\cache\hf"
set "NUMBA_CACHE_DIR=%~dp0..\cache\numba"
set "SYCL_CACHE_PERSISTENT=1"
set "SYCL_CACHE_DIR=%~dp0..\cache\sycl"
rem Run operators that the GPU does not support on the CPU instead of stopping.
set "PYTORCH_ENABLE_XPU_FALLBACK=1"
