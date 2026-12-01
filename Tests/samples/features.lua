function join(a, b, upper)
  local s = a .. "-" .. b
  if upper then return s:upper() end
  return s
end

function square(x)
  if x < 0 then x = -x end
  return x * x
end

print(join("foo", "bar", false))
print(join("foo", "bar", true))
print(square(-9))
