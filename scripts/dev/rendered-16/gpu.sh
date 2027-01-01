for i in $(seq 1 300);do
 echo "$(date +%s) $(cat /sys/class/drm/card1/device/gpu_busy_percent) $(awk '/MemAvailable/{print $2}' /proc/meminfo)"
 grep -q 'end 16\|ERROR' live7.log && break
 sleep 1
done
